import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import type { AgentSettings, ModelRetryPolicy } from "../src/config.js";
import { ModelAdapter, ModelCallError } from "../src/model/adapter.js";
import { SpendCapError, SpendMeter, UnmeteredCallError } from "../src/model/spend.js";
import type { ConverseRequest, ConverseResponse } from "../src/model/types.js";

const SEED = 20261216;
const RUNS = 100;

const prices = {
  small: { inputPerMillion: 1, outputPerMillion: 0 },
  large: { inputPerMillion: 1, outputPerMillion: 0 },
  standby: { inputPerMillion: 1, outputPerMillion: 0 },
};

function agent(): AgentSettings {
  return {
    framework: "test",
    stepUpAfterFailures: 1,
    modelLadder: [
      { provider: "primary", name: "small" },
      { provider: "second", name: "large" },
    ],
    fallback: [{ provider: "backup", name: "standby" }],
  };
}

function orderFor(onOutage: ModelRetryPolicy["onOutage"]): string[] {
  return onOutage === "next_rung" ? ["primary", "second", "backup"] : ["primary", "backup"];
}

const ping = { messages: [{ role: "user" as const, content: [{ text: "ping" }] }] };

function answered(text: string): ConverseResponse {
  return {
    stopReason: "end_turn",
    output: { message: { role: "assistant", content: [{ text }] } },
    usage: { inputTokens: 1_000_000, outputTokens: 0 },
  };
}

type Sample = {
  attempts: number;
  dead: number;
  onOutage: ModelRetryPolicy["onOutage"];
  secret: string;
};

async function outageHolds(sample: Sample): Promise<boolean> {
  const order = orderFor(sample.onOutage);
  const dead = Math.min(sample.dead, order.length);
  const calls: string[] = [];
  const client = {
    async converse(request: ConverseRequest): Promise<ConverseResponse> {
      const provider = request.provider ?? "";
      calls.push(provider);
      if (order.indexOf(provider) < dead) throw new Error(sample.secret);
      return answered(provider);
    },
  };
  const meter = new SpendMeter(client, prices, 100);
  const policy: ModelRetryPolicy = { attempts: sample.attempts, backoffMs: 0, onOutage: sample.onOutage };
  const adapter = new ModelAdapter(meter, agent(), "ap-southeast-2", 0, policy);
  try {
    const response = await adapter.converseReliably(ping, async () => undefined);
    const text = response.output.message.content[0];
    const said = text && "text" in text ? text.text : "";
    return (
      said === order[dead] &&
      adapter.currentProvider() === "primary" &&
      calls.length === dead * sample.attempts + 1 &&
      calls[calls.length - 1] === order[dead] &&
      meter.spentUsd() === 1 &&
      !calls.join(" ").includes(sample.secret)
    );
  } catch (error) {
    if (!(error instanceof ModelCallError)) return false;
    return (
      dead === order.length &&
      error.tried.map((entry) => entry.provider).join() === order.join() &&
      error.tried.every((entry) => entry.attempts === sample.attempts) &&
      calls.length === order.length * sample.attempts &&
      meter.spentUsd() === 0 &&
      adapter.currentProvider() === "primary" &&
      !error.message.includes(sample.secret)
    );
  }
}

test("a provider outage follows the retry policy onto the next rung or the fallback and meters each attempt", async () => {
  assert.equal(SEED, 20261216);
  assert.ok(RUNS >= 100);
  const arbitrary = fc.record({
    attempts: fc.integer({ min: 1, max: 3 }),
    dead: fc.integer({ min: 0, max: 3 }),
    onOutage: fc.constantFrom("stay" as const, "next_rung" as const),
    secret: fc.string({ minLength: 1, maxLength: 6, unit: fc.constantFrom(..."abcdef") }).map((body) => `sk-${body}`),
  });
  await fc.assert(fc.asyncProperty(arbitrary, (sample) => outageHolds(sample)), { seed: SEED, numRuns: RUNS });
  const slipped = await fc.check(fc.asyncProperty(arbitrary, async (sample) => sample.dead === 0), {
    seed: SEED,
    numRuns: RUNS,
  });
  assert.equal(slipped.failed, true);
  assert.deepEqual(slipped.counterexample, [{ attempts: 1, dead: 1, onOutage: "stay", secret: "sk-a" }]);
});

test("a spend cap or an unpriced reply stops before the backup provider", async () => {
  const capped: string[] = [];
  const pricey = new SpendMeter(
    {
      async converse(request: ConverseRequest): Promise<ConverseResponse> {
        capped.push(request.provider ?? "");
        return {
          stopReason: "end_turn",
          output: { message: { role: "assistant", content: [{ text: "ok" }] } },
          usage: { inputTokens: 2_000_000, outputTokens: 0 },
        };
      },
    },
    prices,
    1,
  );
  const over = new ModelAdapter(pricey, agent(), "ap-southeast-2", 0, { attempts: 3, backoffMs: 0, onOutage: "next_rung" });
  await assert.rejects(() => over.converseReliably(ping, async () => undefined), (error: unknown) => error instanceof SpendCapError);
  assert.deepEqual(capped, ["primary"]);
  assert.ok(pricey.spentUsd() > 1);

  const bare: string[] = [];
  const unpriced = new SpendMeter(
    {
      async converse(request: ConverseRequest): Promise<ConverseResponse> {
        bare.push(request.provider ?? "");
        return { stopReason: "end_turn", output: { message: { role: "assistant", content: [{ text: "ok" }] } } };
      },
    },
    prices,
    5,
  );
  const missing = new ModelAdapter(unpriced, agent(), "ap-southeast-2", 0, {
    attempts: 2,
    backoffMs: 0,
    onOutage: "next_rung",
  });
  await assert.rejects(
    () => missing.converseReliably(ping, async () => undefined),
    (error: unknown) => error instanceof UnmeteredCallError,
  );
  assert.deepEqual(bare, ["primary"]);
  assert.equal(unpriced.spentUsd(), 0);
});

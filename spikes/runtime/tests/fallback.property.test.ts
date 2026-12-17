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
  const workItem = `item-${sample.attempts}-${sample.dead}`;
  meter.setWorkItem(workItem);
  const policy: ModelRetryPolicy = { attempts: sample.attempts, backoffMs: 0, onOutage: sample.onOutage };
  const adapter = new ModelAdapter(meter, agent(), "ap-southeast-2", 0, policy);
  const models: Record<string, string> = { primary: "small", second: "large", backup: "standby" };
  const ledger = () => meter.attemptsFor(workItem);
  try {
    const response = await adapter.converseReliably(ping, async () => undefined);
    const text = response.output.message.content[0];
    const said = text && "text" in text ? text.text : "";
    const rows = ledger();
    const failed = rows.filter((row) => row.outcome === "failed");
    const ok = rows.filter((row) => row.outcome === "ok");
    return (
      said === order[dead] &&
      adapter.currentProvider() === "primary" &&
      calls.length === dead * sample.attempts + 1 &&
      calls[calls.length - 1] === order[dead] &&
      meter.spentUsd() === 1 &&
      meter.attemptsFor("other-item").length === 0 &&
      rows.length === calls.length &&
      failed.length === dead * sample.attempts &&
      failed.every((row) => row.costUsd === 0 && row.inputTokens === undefined && row.outputTokens === undefined) &&
      ok.length === 1 &&
      ok[0]?.provider === order[dead] &&
      ok[0]?.model === models[order[dead] ?? ""] &&
      ok[0]?.costUsd === 1 &&
      ok[0]?.inputTokens === 1_000_000 &&
      !calls.join(" ").includes(sample.secret)
    );
  } catch (error) {
    if (!(error instanceof ModelCallError)) return false;
    const rows = ledger();
    return (
      dead === order.length &&
      error.tried.map((entry) => entry.provider).join() === order.join() &&
      error.tried.every((entry) => entry.attempts === sample.attempts) &&
      calls.length === order.length * sample.attempts &&
      meter.spentUsd() === 0 &&
      meter.attemptsFor("other-item").length === 0 &&
      rows.length === calls.length &&
      rows.every((row) => row.outcome === "failed" && row.costUsd === 0 && row.provider === calls[rows.indexOf(row)]) &&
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

test("a spend cap stops before the backup, and a reply with no usage falls back at zero cost", async () => {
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
  pricey.setWorkItem("capped-item");
  const over = new ModelAdapter(pricey, agent(), "ap-southeast-2", 0, { attempts: 3, backoffMs: 0, onOutage: "next_rung" });
  await assert.rejects(() => over.converseReliably(ping, async () => undefined), (error: unknown) => error instanceof SpendCapError);
  assert.deepEqual(capped, ["primary"]);
  assert.ok(pricey.spentUsd() > 1);
  const cappedRows = pricey.attemptsFor("capped-item");
  assert.equal(cappedRows.length, 1);
  assert.equal(cappedRows[0]?.outcome, "capped");
  assert.equal(cappedRows[0]?.provider, "primary");
  assert.equal(cappedRows[0]?.model, "small");
  assert.equal(cappedRows[0]?.inputTokens, 2_000_000);
  assert.equal(cappedRows[0]?.costUsd, 2);
  assert.equal(pricey.attemptsFor("other-item").length, 0);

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
  unpriced.setWorkItem("bare-item");
  const missing = new ModelAdapter(unpriced, agent(), "ap-southeast-2", 0, {
    attempts: 2,
    backoffMs: 0,
    onOutage: "next_rung",
  });
  await assert.rejects(
    () => missing.converseReliably(ping, async () => undefined),
    (error: unknown) => error instanceof ModelCallError,
  );
  assert.deepEqual(bare, ["primary", "primary", "second", "second", "backup", "backup"]);
  assert.equal(unpriced.spentUsd(), 0);
  const bareRows = unpriced.attemptsFor("bare-item");
  assert.equal(bareRows.length, bare.length);
  assert.deepEqual(
    bareRows.map((row) => row.provider),
    bare,
  );
  assert.ok(bareRows.every((row) => row.outcome === "failed" && row.costUsd === 0 && row.inputTokens === undefined));

  const priced: string[] = [];
  const noPrice = new SpendMeter(
    {
      async converse(request: ConverseRequest): Promise<ConverseResponse> {
        priced.push(request.provider ?? "");
        return {
          stopReason: "end_turn",
          output: { message: { role: "assistant", content: [{ text: "ok" }] } },
          usage: { inputTokens: 3, outputTokens: 4 },
        };
      },
    },
    {},
    5,
  );
  noPrice.setWorkItem("unpriced-item");
  const stopped = new ModelAdapter(noPrice, agent(), "ap-southeast-2", 0, {
    attempts: 2,
    backoffMs: 0,
    onOutage: "next_rung",
  });
  await assert.rejects(
    () => stopped.converseReliably(ping, async () => undefined),
    (error: unknown) => error instanceof UnmeteredCallError,
  );
  assert.deepEqual(priced, ["primary"]);
  assert.equal(noPrice.spentUsd(), 0);
  const pricedRows = noPrice.attemptsFor("unpriced-item");
  assert.equal(pricedRows.length, 1);
  assert.equal(pricedRows[0]?.outcome, "failed");
  assert.equal(pricedRows[0]?.costUsd, 0);
  assert.equal(pricedRows[0]?.inputTokens, 3);
  assert.equal(pricedRows[0]?.outputTokens, 4);
});

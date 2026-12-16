import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { setLogger } from "@google/adk";

import { engineerResult, startContractServer } from "../src/a2a/stub-server.js";
import { ChiefRuntime } from "../src/chief/runtime.js";
import { loadConfig } from "../src/config.js";
import { SqliteTeamMemory } from "../src/memory.js";
import { chiefDraftResponse, ScriptedBedrockClient } from "../src/model/fake-client.js";
import type { ConverseRequest, ConverseResponse } from "../src/model/types.js";

setLogger(null);

const configDir = fileURLToPath(new URL("../../config", import.meta.url));
const morningMs = 1440 * 60_000;

let exclusive = Promise.resolve();

function alone<T>(body: () => Promise<T>): Promise<T> {
  const run = exclusive.then(body, body);
  exclusive = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function installClock(take: (ms: number) => boolean, fire: boolean): { delays: number[]; restore(): void } {
  const original = globalThis.setTimeout;
  const parked: Array<ReturnType<typeof setTimeout>> = [];
  const delays: number[] = [];
  globalThis.setTimeout = ((callback: TimerHandler, delay?: number, ...args: unknown[]) => {
    const ms = typeof delay === "number" ? delay : 0;
    if (take(ms)) {
      delays.push(ms);
      if (fire && typeof callback === "function") callback(...(args as []));
      const handle = original(() => undefined, 2_147_483_647);
      parked.push(handle);
      return handle;
    }
    return original(callback as () => void, delay as number, ...(args as []));
  }) as unknown as typeof setTimeout;
  return {
    delays,
    restore() {
      globalThis.setTimeout = original;
      for (const handle of parked) clearTimeout(handle);
    },
  };
}

function okResponse(): ConverseResponse {
  return {
    stopReason: "end_turn",
    output: { message: { role: "assistant", content: [{ text: "ok" }] } },
    usage: { inputTokens: 1, outputTokens: 1 },
  };
}

test("the default scheduler arms the capped node timer and stop clears it", async () => {
  await alone(async () => {
    const workRoot = mkdtempSync(path.join(tmpdir(), "trio-default-schedule-"));
    const memory = new SqliteTeamMemory(path.join(workRoot, "memory.db"));
    const originalClear = globalThis.clearTimeout;
    let cleared = 0;
    globalThis.clearTimeout = ((handle: ReturnType<typeof setTimeout>) => {
      cleared += 1;
      return originalClear(handle);
    }) as typeof clearTimeout;
    const clock = installClock((ms) => ms === morningMs, false);
    const runtime = new ChiefRuntime({
      config: loadConfig(configDir, "payments"),
      memory,
      bedrock: new ScriptedBedrockClient(() => okResponse()),
      workRoot,
      engineerCardUrl: "http://127.0.0.1:9",
      testerCardUrl: "http://127.0.0.1:9",
      now: () => new Date("2026-12-16T03:00:00Z"),
    });
    try {
      runtime.armScheduler(Date.parse("2026-12-16T03:00:00Z"));
      assert.deepEqual(clock.delays, [morningMs]);
      runtime.stop();
      assert.ok(cleared >= 1);
    } finally {
      clock.restore();
      globalThis.clearTimeout = originalClear;
    }
  });
});

test("the default chief sleep waits through the capped timer", async () => {
  await alone(async () => {
    const workRoot = mkdtempSync(path.join(tmpdir(), "trio-default-sleep-"));
    const memory = new SqliteTeamMemory(path.join(workRoot, "memory.db"));
    let failed = false;
    const bedrock = new ScriptedBedrockClient((request) => {
      if (!failed && request.system !== "Role: engineer" && request.system !== "Role: tester") {
        failed = true;
        throw new Error("temporary");
      }
      return chiefDraftResponse(request);
    });
    const clock = installClock((ms) => ms === 100 || ms === 200, true);
    const runtime = new ChiefRuntime({
      config: loadConfig(configDir, "payments"),
      memory,
      bedrock,
      workRoot,
      engineerCardUrl: "http://127.0.0.1:9",
      testerCardUrl: "http://127.0.0.1:9",
      now: () => new Date("2026-12-16T03:00:00Z"),
      schedule: () => ({ cancel() {} }),
    });
    try {
      const result = await runtime.accept({
        id: "chat-1",
        kind: "chat",
        team: "payments",
        text: "Refuse a refund over the paid amount",
      });
      assert.equal(result.stalled, undefined);
      assert.equal(runtime.currentItem()?.state, "WaitingOwnerYes");
      assert.ok(clock.delays.includes(100), clock.delays.join(","));
    } finally {
      clock.restore();
    }
  });
});

test("the default model sleep waits through the capped timer", async () => {
  await alone(async () => {
    const workRoot = mkdtempSync(path.join(tmpdir(), "trio-default-model-sleep-"));
    const memory = new SqliteTeamMemory(path.join(workRoot, "memory.db"));
    const engineer = await startContractServer({
      name: "engineer",
      description: "Stub engineer",
      skill: "build",
      requests: [],
      handle: (input) => engineerResult(input, { n: 0 }, { team: "payments", repository: "gwasan/trio" }),
    });
    let engineerCalls = 0;
    const bedrock = new ScriptedBedrockClient((request: ConverseRequest) => {
      if (request.system === "Role: engineer") {
        engineerCalls += 1;
        if (engineerCalls === 1) throw new Error("temporary");
        return okResponse();
      }
      return chiefDraftResponse(request);
    });
    const clock = installClock((ms) => ms === 100 || ms === 200, true);
    const runtime = new ChiefRuntime({
      config: loadConfig(configDir, "payments"),
      memory,
      bedrock,
      workRoot,
      engineerCardUrl: engineer.url,
      testerCardUrl: "http://127.0.0.1:9",
      now: () => new Date("2026-12-16T03:00:00Z"),
      schedule: () => ({ cancel() {} }),
    });
    try {
      await runtime.accept({
        id: "chat-1",
        kind: "chat",
        team: "payments",
        text: "Refuse a refund over the paid amount",
      });
      const item = runtime.currentItem();
      assert.ok(item);
      const approved = await runtime.accept({
        id: "yes-1",
        kind: "github",
        team: "payments",
        identifier: item.identifier,
        trigger: "owner_yes_spec",
      });
      assert.equal(approved.state, "GateChecks");
      assert.ok(clock.delays.includes(100), clock.delays.join(","));
    } finally {
      clock.restore();
      await engineer.close();
    }
  });
});

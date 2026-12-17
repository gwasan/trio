import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { setLogger } from "@google/adk";

import { specFileReady } from "@trio/runtime";

import { ChiefRuntime } from "../src/chief/runtime.js";
import { loadConfig } from "../src/config.js";
import { SqliteTeamMemory } from "../src/memory.js";
import { ScriptedBedrockClient, chiefDraftResponse } from "../src/model/fake-client.js";
import type { ConverseResponse } from "../src/model/types.js";
import { runLocalWorkItem } from "../src/run-work.js";

setLogger(null);

const configDir = fileURLToPath(new URL("../../config", import.meta.url));

function claimWithoutFile(): ConverseResponse {
  return {
    stopReason: "end_turn",
    output: { message: { role: "assistant", content: [{ text: "I have written the spec." }] } },
    usage: { inputTokens: 2, outputTokens: 2 },
  };
}

test("a model that claims a spec without a file is not success and steps the ladder", async () => {
  const workRoot = mkdtempSync(path.join(tmpdir(), "trio-missing-spec-"));
  const memory = new SqliteTeamMemory(path.join(workRoot, "memory.db"));
  const bedrock = new ScriptedBedrockClient(claimWithoutFile);
  const runtime = new ChiefRuntime({
    config: loadConfig(configDir, "payments"),
    memory,
    bedrock,
    workRoot,
    throughRegistry: true,
    engineerCardUrl: "http://127.0.0.1:9",
    testerCardUrl: "http://127.0.0.1:9",
    runGate: async () => ({ ok: true, log: "", defer: true }),
    sleep: async () => undefined,
    schedule: () => ({ cancel() {} }),
  });
  try {
    const result = await runtime.accept({
      id: "chat-missing-file",
      kind: "chat",
      team: "payments",
      text: "add GET /refunds/:id",
    });
    assert.equal(result.accepted, false);
    assert.equal(result.stalled, true);
    assert.notEqual(result.state, "SpecDrafted");
    assert.notEqual(result.state, "WaitingOwnerYes");
    const item = runtime.currentItem();
    assert.ok(item);
    assert.equal(specFileReady(workRoot, item.team, item.identifier), false);
    const models = bedrock.calls.map((call) => call.modelId);
    assert.ok(models.includes("openai.gpt-oss-20b-1:0"));
    assert.ok(models.includes("qwen.qwen3-coder-30b-a3b-v1:0"));
    assert.ok(models.includes("openai.gpt-oss-120b-1:0"));
    assert.ok(bedrock.calls.every((call) => call.provider === "bedrock"));
    assert.ok(runtime.spentUsd() > 0);
  } finally {
    runtime.stop();
    memory.close();
  }
});

test("the fake provider writes a spec file and launches OpenHands headless", async () => {
  const workRoot = mkdtempSync(path.join(tmpdir(), "trio-run-fake-"));
  const bedrock = new ScriptedBedrockClient(chiefDraftResponse);
  const launched: string[][] = [];
  const result = await runLocalWorkItem({
    team: "payments",
    request: "add GET /refunds/:id",
    workRoot,
    configDir,
    dockerPresent: true,
    bedrock,
    spawnEngineer: (launch) => {
      launched.push([launch.command, ...launch.args]);
      return { code: 0 };
    },
  });
  assert.equal(result.ok, true);
  assert.ok(result.specPath);
  assert.equal(result.state, "WaitingOwnerYes");
  assert.ok(result.spentUsd > 0);
  assert.equal(launched.length, 1);
  assert.equal(launched[0]?.[0], "docker");
  assert.ok(launched[0]?.includes("--headless"));
  assert.ok(bedrock.calls.length > 0);
  assert.ok(bedrock.calls.every((call) => call.provider === "bedrock"));
});

test("a missing Docker daemon fails before a model call", async () => {
  const workRoot = mkdtempSync(path.join(tmpdir(), "trio-run-docker-"));
  const bedrock = new ScriptedBedrockClient(() => {
    throw new Error("the model must not be called");
  });
  await assert.rejects(
    () =>
      runLocalWorkItem({
        team: "payments",
        request: "add GET /refunds/:id",
        workRoot,
        configDir,
        dockerPresent: false,
        bedrock,
      }),
    /Docker is required/,
  );
  assert.equal(bedrock.calls.length, 0);
});

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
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
import type { ConverseRequest, ConverseResponse } from "../src/model/types.js";
import { runLocalWorkItem, runtimeConfigDir } from "../src/run-work.js";

setLogger(null);

const configDir = fileURLToPath(new URL("../../config", import.meta.url));

test("the runner reads the spike config next to the source or the dist build", () => {
  assert.equal(runtimeConfigDir(), configDir);
});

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

test("the fake provider writes a spec and stops at WaitingOwnerYes without Docker", async () => {
  const workRoot = mkdtempSync(path.join(tmpdir(), "trio-run-fake-"));
  const bedrock = new ScriptedBedrockClient(chiefDraftResponse);
  const launched: string[][] = [];
  const result = await runLocalWorkItem({
    team: "payments",
    request: "add GET /refunds/:id",
    workRoot,
    configDir,
    dockerPresent: false,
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
  assert.equal(launched.length, 0);
  assert.ok(bedrock.calls.length > 0);
  assert.ok(bedrock.calls.every((call) => call.provider === "bedrock"));
});

test("aws mode fails closed on a missing profile and an injected client still receives the call", async () => {
  const previousMode = process.env.TRIO_BEDROCK_MODE;
  const previousProfile = process.env.AWS_PROFILE;
  process.env.TRIO_BEDROCK_MODE = "aws";
  process.env.AWS_PROFILE = "nonexistent-profile-qa";
  const request = "add GET /refunds/:id";
  try {
    const missing = await runLocalWorkItem({
      team: "payments",
      request,
      workRoot: mkdtempSync(path.join(tmpdir(), "trio-run-aws-")),
      configDir,
      dockerPresent: true,
      spawnEngineer: () => {
        throw new Error("the engineer must not start");
      },
    });
    assert.equal(missing.ok, false);
    assert.match(missing.error ?? "", /^Fix: /);
    assert.match(missing.error ?? "", /credential/i);
    assert.equal((missing.error ?? "").includes("nonexistent-profile-qa"), false);
    assert.equal((missing.error ?? "").includes(request), false);
    assert.equal(missing.state, undefined);

    const bedrock = new ScriptedBedrockClient(chiefDraftResponse);
    const recorded = await runLocalWorkItem({
      team: "payments",
      request,
      workRoot: mkdtempSync(path.join(tmpdir(), "trio-run-injected-")),
      configDir,
      dockerPresent: true,
      bedrock,
      spawnEngineer: () => ({ code: 0 }),
    });
    assert.equal(recorded.ok, true);
    assert.equal(recorded.state, "WaitingOwnerYes");
    assert.ok(bedrock.calls.length > 0);
  } finally {
    if (previousMode === undefined) delete process.env.TRIO_BEDROCK_MODE;
    else process.env.TRIO_BEDROCK_MODE = previousMode;
    if (previousProfile === undefined) delete process.env.AWS_PROFILE;
    else process.env.AWS_PROFILE = previousProfile;
  }
});

test("a missing Docker daemon does not block the spec draft", async () => {
  const workRoot = mkdtempSync(path.join(tmpdir(), "trio-run-docker-"));
  const bedrock = new ScriptedBedrockClient(chiefDraftResponse);
  const result = await runLocalWorkItem({
    team: "payments",
    request: "add GET /refunds/:id",
    workRoot,
    configDir,
    dockerPresent: false,
    bedrock,
    spawnEngineer: () => {
      throw new Error("the engineer must not start");
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.state, "WaitingOwnerYes");
  assert.ok(bedrock.calls.length > 0);
});

test("a ValidationException is the Fix line, with spend, and leaves no spec", async () => {
  const workRoot = mkdtempSync(path.join(tmpdir(), "trio-run-validation-"));
  const request = "add GET /refunds/:id";
  const result = await runLocalWorkItem({
    team: "payments",
    request,
    workRoot,
    configDir,
    dockerPresent: false,
    bedrock: new ScriptedBedrockClient(() => {
      throw new Error("ValidationException: the model id is not allowed");
    }),
  });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /^Fix: Bedrock did not answer\./);
  assert.match(result.error ?? "", /ValidationException: the model id is not allowed/);
  assert.equal((result.error ?? "").includes(request), false);
  assert.equal(typeof result.spentUsd, "number");
  const specs = path.join(workRoot, "specs", "payments");
  let files: string[] = [];
  try {
    files = readdirSync(specs);
  } catch {
    files = [];
  }
  assert.deepEqual(files, []);
});

const firstModel = "openai.gpt-oss-20b-1:0";
const secondModel = "qwen.qwen3-coder-30b-a3b-v1:0";
const thirdModel = "openai.gpt-oss-120b-1:0";

function pythonThenNext(request: ConverseRequest): ConverseResponse {
  const hadTool = request.messages.some((message) => message.content.some((part) => "toolResult" in part));
  if (request.modelId === firstModel) {
    if (!hadTool) {
      return {
        stopReason: "tool_use",
        output: {
          message: {
            role: "assistant",
            content: [
              {
                toolUse: {
                  toolUseId: "py-1",
                  name: "write_work_item",
                  input: {
                    why: "Refunds",
                    checks: [{ number: 1, says: "returns the refund", test: "apps/payments/api/tests/refunds.py" }],
                  },
                },
              },
            ],
          },
        },
        usage: { inputTokens: 10, outputTokens: 4 },
      };
    }
    return {
      stopReason: "end_turn",
      output: { message: { role: "assistant", content: [{ text: "I cannot produce the checks." }] } },
      usage: { inputTokens: 10, outputTokens: 4 },
    };
  }
  return chiefDraftResponse(request);
}

test("a .py check steps to the next model, which writes a .test.ts spec", async () => {
  const workRoot = mkdtempSync(path.join(tmpdir(), "trio-run-py-"));
  const bedrock = new ScriptedBedrockClient(pythonThenNext);
  const result = await runLocalWorkItem({
    team: "payments",
    request: "add GET /refunds/:id",
    workRoot,
    configDir,
    dockerPresent: false,
    bedrock,
    spawnEngineer: () => {
      throw new Error("the engineer must not start");
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.state, "WaitingOwnerYes");
  assert.ok(result.specPath);
  const spec = readFileSync(result.specPath, "utf8");
  assert.match(spec, /\.test\.ts/);
  assert.equal(spec.includes(".py"), false);
  const models = bedrock.calls.map((call) => call.modelId);
  assert.equal(models[0], firstModel);
  assert.ok(models.includes(secondModel));
  assert.equal(models.includes(thirdModel), false);
  const told = JSON.stringify(bedrock.calls[0]);
  assert.match(told, /apps\/payments\/api\/tests\/<name>\.test\.ts/);
  assert.match(told, /apps\/<team>\/api\/tests\/<name>\.test\.ts/);
  const correction = bedrock.calls.find((call) => call.modelId === firstModel && JSON.stringify(call.messages).includes(".py"));
  assert.ok(correction);
  assert.match(JSON.stringify(correction.messages), /A \.test\.ts path is required \(not \.py or missing\)/);
});

test("a spend cap stops the ladder before the next model", async () => {
  const workRoot = mkdtempSync(path.join(tmpdir(), "trio-run-cap-"));
  const request = "add GET /refunds/:id";
  const bedrock = new ScriptedBedrockClient(pythonThenNext);
  const result = await runLocalWorkItem({
    team: "payments",
    request,
    workRoot,
    configDir,
    dockerPresent: false,
    spendCapUsd: 0,
    bedrock,
  });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /Spend cap exceeded/);
  assert.equal((result.error ?? "").includes(request), false);
  assert.deepEqual(
    bedrock.calls.map((call) => call.modelId),
    [firstModel],
  );
  const specs = path.join(workRoot, "specs", "payments");
  let files: string[] = [];
  try {
    files = readdirSync(specs);
  } catch {
    files = [];
  }
  assert.deepEqual(files, []);
});

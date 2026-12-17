import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { setLogger } from "@google/adk";
import { ConverseCommand, type ConverseCommandOutput } from "@aws-sdk/client-bedrock-runtime";

import { handOff } from "../src/a2a/handoff.js";
import { startEventServer } from "../src/server.js";
import { engineerResult, pullRequestUrl, startAgent, startContractServer, testerResult } from "../src/a2a/stub-server.js";
import { lostRequestConstraints } from "../src/chief/agent.js";
import { ChiefRuntime } from "../src/chief/runtime.js";
import { loadConfig } from "../src/config.js";
import { ENGINEER_BRIEF } from "../src/engineer/brief.js";
import { openHandsLaunch } from "../src/engineer/openhands.js";
import { SqliteTeamMemory } from "../src/memory.js";
import { AwsBedrockConverseClient } from "../src/model/aws-client.js";
import { ModelAdapter } from "../src/model/adapter.js";
import { ScriptedBedrockClient, chiefDraftResponse } from "../src/model/fake-client.js";
import { SpendMeter, usageFromOpenHandsState } from "../src/model/spend.js";
import type { ConverseResponse } from "../src/model/types.js";
import { commandForTest, planTeamTests } from "../src/tester/run.js";
import { specRelativePath, writeWorkItem } from "../src/work-item.js";
import type { WorkItem } from "../src/state-machine.js";

setLogger(null);

const configDir = fileURLToPath(new URL("../../config", import.meta.url));
const region = "ap-southeast-2";

function item(name: string): WorkItem {
  return {
    identifier: "payments-20261216-01",
    team: "payments",
    name,
    state: "Requested",
    retryCount: 0,
    stalled: false,
    why: name,
    checks: [{ number: 1, says: "keeps the request", test: "apps/payments/api/tests/keep.test.ts" }],
    checksLocked: false,
  };
}

test("the work item id and spec path stay on the first draft", () => {
  const first = specRelativePath(item("show-the-fare"));
  const rewritten = specRelativePath(item("show-the-seeded-fare"));
  assert.equal(first, "specs/payments/payments-20261216-01.md");
  assert.equal(rewritten, first);
  const root = mkdtempSync(path.join(tmpdir(), "trio-spec-"));
  const stale = path.join(root, "specs/payments/payments-20261216-01-show-the-fare.md");
  mkdirSync(path.dirname(stale), { recursive: true });
  writeFileSync(stale, "---\nidentifier: payments-20261216-01\nteam: payments\nstate: Requested\n---\nWhy: old\n");
  writeWorkItem(root, item("show-the-seeded-fare"));
  assert.deepEqual(readdirSync(path.join(root, "specs/payments")).sort(), ["payments-20261216-01.md"]);
});

test("the tester runs every team test and each named check must exist", () => {
  const root = mkdtempSync(path.join(tmpdir(), "trio-tests-"));
  mkdirSync(path.join(root, "apps/payments/api/tests"), { recursive: true });
  mkdirSync(path.join(root, "apps/payments/web/tests"), { recursive: true });
  writeFileSync(path.join(root, "apps/payments/api/tests/existing.test.ts"), "test\n");
  writeFileSync(path.join(root, "apps/payments/web/tests/screen.spec.ts"), "test\n");
  const plan = planTeamTests(root, "payments", [
    { test: "apps/payments/api/tests/existing.test.ts" },
    { test: "apps/payments/api/tests/missing.test.ts" },
  ]);
  assert.ok(plan.files.some((file) => file.endsWith("apps/payments/api/tests/existing.test.ts")));
  assert.ok(plan.files.some((file) => file.endsWith("apps/payments/web/tests/screen.spec.ts")));
  assert.deepEqual(plan.missing, ["apps/payments/api/tests/missing.test.ts"]);
  assert.deepEqual(commandForTest("apps/payments/web/tests/screen.spec.ts").slice(0, 3), [
    "node",
    "node_modules/@playwright/test/cli.js",
    "test",
  ]);
  assert.ok(commandForTest("apps/payments/api/tests/existing.test.ts").includes("--test"));
  assert.match(ENGINEER_BRIEF, /Run the gate before reporting done/);
});

test("a renamed name or a dropped limit fails the draft", () => {
  const request = "Add validatePayment for a whole number of cents from 1 to 1,000,000.";
  const renamed = lostRequestConstraints(request, [
    { says: "ValidatePayment accepts a whole number of cents from 1 to 1,000,000." },
  ]);
  assert.ok(renamed.includes("validatePayment"));
  const dropped = lostRequestConstraints(request, [{ says: "validatePayment accepts 1 to 1,000,000 cents." }]);
  assert.ok(dropped.includes("whole number of cents"));
  assert.deepEqual(
    lostRequestConstraints(request, [{ says: "validatePayment accepts a whole number of cents from 1 to 1,000,000." }]),
    [],
  );
});

test("startContractServer waits for an async handler", async () => {
  let finished = false;
  const server = await startContractServer({
    name: "engineer",
    description: "async engineer",
    skill: "build",
    requests: [],
    handle: async (input) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      finished = true;
      return engineerResult(input, { n: 0 }, { team: "payments", repository: "gwasan/trio" });
    },
  });
  try {
    const text = await handOff({
      name: "engineer",
      cardUrl: server.url,
      task: {
        taskFile: "specs/payments/payments-20261216-01.md",
        repository: "gwasan/trio",
        team: "payments",
        identifier: "payments-20261216-01",
      },
    });
    assert.equal(finished, true);
    assert.match(text, /work\/payments\/payments-20261216-01/);
  } finally {
    await server.close();
  }
});

test("OpenHands launches one throwaway container per task", () => {
  const first = openHandsLaunch({
    model: "openai.gpt-oss-20b-1:0",
    profile: "gday",
    region,
    promptFile: "/tmp/prompt.txt",
    taskFile: "specs/payments/payments-20261216-01.md",
    team: "payments",
    lastFailure: "typecheck failed",
    taskId: "payments-20261216-01",
    repositoryDir: "/tmp/trio",
    token: "scoped-token",
  });
  const second = openHandsLaunch({
    model: "openai.gpt-oss-20b-1:0",
    profile: "gday",
    region,
    promptFile: "/tmp/prompt.txt",
    taskFile: "specs/payments/payments-20261216-02.md",
    team: "payments",
    lastFailure: "",
    taskId: "payments-20261216-02",
    repositoryDir: "/tmp/trio",
    token: "scoped-token",
  });
  assert.equal(first.command, "docker");
  assert.equal(first.container, "trio-payments-task-payments-20261216-01");
  assert.equal(second.container, "trio-payments-task-payments-20261216-02");
  assert.notEqual(first.container, second.container);
  assert.ok(first.args.includes("--rm"));
  assert.ok(first.args.includes("--name"));
  assert.equal(first.args[first.args.indexOf("--name") + 1], first.container);
  const imageAt = first.args.indexOf("ghcr.io/all-hands-ai/openhands:0.39");
  assert.deepEqual(first.args.slice(imageAt + 1), ["--headless", "--json", "--override-with-envs", "-f", "/tmp/prompt.txt"]);
  assert.equal(first.args.includes("scoped-token"), false);
  assert.equal(first.env.GH_TOKEN, "scoped-token");
  assert.equal(first.env.LLM_MODEL, "bedrock/converse/openai.gpt-oss-20b-1:0");
  assert.equal(first.env.AWS_PROFILE, "gday");
  assert.match(first.prompt, /Run the gate before reporting done/);
  assert.match(first.prompt, /typecheck failed/);
});

test("the engineer task carries the model and the gate log tail", async () => {
  const workRoot = mkdtempSync(path.join(tmpdir(), "trio-task-"));
  const requests: unknown[] = [];
  const engineer = await startContractServer({
    name: "engineer",
    description: "records the task",
    skill: "build",
    requests,
    handle: (input) => engineerResult(input, { n: 0 }, { team: "payments", repository: "gwasan/trio" }),
  });
  const tester = await startContractServer({
    name: "tester",
    description: "unused",
    skill: "test",
    requests: [],
    handle: (input) => testerResult(input, "pass", () => path.join(workRoot, "evidence.txt")),
  });
  let gates = 0;
  const runtime = new ChiefRuntime({
    config: loadConfig(configDir, "payments"),
    memory: new SqliteTeamMemory(path.join(workRoot, "memory.db")),
    bedrock: new ScriptedBedrockClient(chiefDraftResponse),
    workRoot,
    engineerCardUrl: engineer.url,
    testerCardUrl: tester.url,
    now: () => new Date("2026-12-16T03:00:00Z"),
    sleep: async () => undefined,
    schedule: () => ({ cancel() {} }),
    runGate: async () => {
      gates += 1;
      if (gates === 1) return { ok: false, log: `${"x".repeat(5000)}TYPECHECK FAILED` };
      return { ok: true, log: "", defer: true };
    },
  });
  try {
    await runtime.accept({ id: "chat-1", kind: "chat", team: "payments", text: "Show the fare" });
    const current = runtime.currentItem();
    assert.ok(current);
    await runtime.accept({
      id: "yes-1",
      kind: "github",
      team: "payments",
      identifier: current.identifier,
      trigger: "owner_yes_spec",
    });
    assert.equal(requests.length, 2);
    const second = requests[1] as { model: string; lastFailure: string; repositoryUrl?: string };
    assert.equal(second.model, "qwen.qwen3-coder-30b-a3b-v1:0");
    assert.match(second.lastFailure, /TYPECHECK FAILED$/);
    assert.equal(second.lastFailure.length <= 4000, true);
    assert.equal(second.repositoryUrl, "https://github.com/gwasan/trio");
  } finally {
    await engineer.close();
    await tester.close();
  }
});

test("a repository url is used for pull request links and the tester", () => {
  const remote = "file:///tmp/trio-remote.git";
  const result = engineerResult(
    {
      taskFile: "specs/payments/payments-20261216-01.md",
      repository: "local/trio",
      team: "payments",
      identifier: "payments-20261216-01",
    },
    { n: 0 },
    { team: "payments", repository: "local/trio" },
    { repositoryUrl: remote },
  );
  assert.equal(result.pullRequest, pullRequestUrl("local/trio", result.branch, 1, remote));
  assert.equal(result.pullRequest, `${remote}#${result.branch}`);
  const verdict = testerResult(
    { commit: "abc123def456", repository: "local/trio", checks: [{ number: 1 }] },
    "pass",
    () => "evidence/local.txt",
    { repository: "local/trio" },
  );
  assert.equal(verdict.verdict, "pass");
});

test("TRIO_BEDROCK_MODE overrides config/base.yaml", () => {
  const previous = process.env.TRIO_BEDROCK_MODE;
  process.env.TRIO_BEDROCK_MODE = "aws";
  try {
    assert.equal(loadConfig(configDir, "payments").bedrockMode, "aws");
  } finally {
    if (previous === undefined) delete process.env.TRIO_BEDROCK_MODE;
    else process.env.TRIO_BEDROCK_MODE = previous;
  }
  assert.equal(loadConfig(configDir, "payments").bedrockMode, "fake");
});

test("each agent sends its configured max_tokens", async () => {
  let command: ConverseCommand | undefined;
  const client = new AwsBedrockConverseClient({
    region,
    profile: "gday",
    createSdk: () => ({
      async send(next: ConverseCommand): Promise<ConverseCommandOutput> {
        command = next;
        return {
          $metadata: {},
          stopReason: "end_turn",
          output: { message: { role: "assistant", content: [{ text: "ok" }] } },
          usage: undefined,
          metrics: undefined,
        };
      },
    }),
  });
  await client.converse({
    modelId: "openai.gpt-oss-20b-1:0",
    region,
    maxTokens: 2048,
    messages: [{ role: "user", content: [{ text: "ping" }] }],
  });
  assert.equal(command?.input.inferenceConfig?.maxTokens, 2048);
  client.destroy();
  const scripted = new ScriptedBedrockClient(
    (): ConverseResponse => ({ stopReason: "end_turn", output: { message: { role: "assistant", content: [{ text: "ok" }] } } }),
  );
  const adapter = new ModelAdapter(
    scripted,
    {
      framework: "google-adk",
      modelLadder: [{ provider: "bedrock", name: "openai.gpt-oss-20b-1:0" }],
      stepUpAfterFailures: 1,
      maxTokens: 2048,
    },
    region,
  );
  await adapter.converse({ messages: [{ role: "user", content: [{ text: "ping" }] }] });
  assert.equal(scripted.calls[0]?.maxTokens, 2048);
  assert.equal(loadConfig(configDir, "payments").agents.engineer.maxTokens, 8192);
});

test("the engineer reports back after the handoff has returned", async () => {
  let release = (): void => undefined;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let finished = false;
  const agent = await startAgent({
    name: "engineer",
    description: "reports later",
    skill: "build",
    handle: async () => {
      await hold;
      finished = true;
      return { branch: "work/payments/id", pullRequest: "file:///tmp/remote.git#work/payments/id", commit: "abc123def456" };
    },
  });
  try {
    const text = await handOff({ name: "engineer", cardUrl: agent.url, task: { hello: true } });
    assert.equal(finished, false);
    assert.match(text, /"accepted":true/);
    release();
    await agent.settled;
    assert.equal(finished, true);
  } finally {
    await agent.close();
  }
});

test("the spend meter stops the work item and counts OpenHands tokens", async () => {
  const price = { "openai.gpt-oss-20b-1:0": { inputPerMillion: 1_000_000, outputPerMillion: 0 } };
  const inner = new ScriptedBedrockClient(
    (): ConverseResponse => ({
      stopReason: "end_turn",
      output: { message: { role: "assistant", content: [{ text: "ok" }] } },
      usage: { inputTokens: 2, outputTokens: 0 },
    }),
  );
  const meter = new SpendMeter(inner, price, 1);
  await assert.rejects(meter.converse({ modelId: "openai.gpt-oss-20b-1:0", region, messages: [] }), /Spend cap exceeded/);
  const usage = usageFromOpenHandsState({
    stats: { usage_to_metrics: { agent: { token_usages: [{ prompt_tokens: 10, completion_tokens: 4 }] } } },
  });
  assert.deepEqual(usage, { inputTokens: 10, outputTokens: 4 });
  const capped = new SpendMeter(inner, price, 1);
  assert.throws(() => capped.add("openai.gpt-oss-20b-1:0", usage.inputTokens, usage.outputTokens), /Spend cap exceeded/);
  const silent = new SpendMeter(
    new ScriptedBedrockClient(
      (): ConverseResponse => ({ stopReason: "end_turn", output: { message: { role: "assistant", content: [{ text: "ok" }] } } }),
    ),
    price,
    5,
  );
  silent.setWorkItem("silent-item");
  await assert.rejects(
    () => silent.converse({ modelId: "openai.gpt-oss-20b-1:0", provider: "bedrock", region, messages: [] }),
    /no usage block/,
  );
  const silentRows = silent.attemptsFor("silent-item");
  assert.equal(silentRows.length, 1);
  assert.equal(silentRows[0]?.outcome, "failed");
  assert.equal(silentRows[0]?.costUsd, 0);
  assert.equal(silentRows[0]?.provider, "bedrock");
  assert.equal(silent.attemptsFor("other-item").length, 0);
});

test("the chief draft spend cap stalls the item and keeps the wake", async () => {
  const workRoot = mkdtempSync(path.join(tmpdir(), "trio-cap-draft-"));
  const memory = new SqliteTeamMemory(path.join(workRoot, "memory.db"));
  const runtime = new ChiefRuntime({
    config: { ...loadConfig(configDir, "payments"), spendCapUsd: 0 },
    memory,
    bedrock: new ScriptedBedrockClient(chiefDraftResponse),
    workRoot,
    engineerCardUrl: "http://127.0.0.1:9",
    testerCardUrl: "http://127.0.0.1:9",
    runGate: async () => ({ ok: true, log: "", defer: true }),
    now: () => new Date("2026-12-16T03:00:00Z"),
    sleep: async () => undefined,
    schedule: () => ({ cancel() {} }),
  });
  try {
    const result = await runtime.accept({ id: "chat-cap", kind: "chat", team: "payments", text: "Refund the fare" });
    assert.equal(result.stalled, true);
    assert.equal(runtime.currentItem()?.stalled, true);
    assert.equal(runtime.currentItem()?.state, "Requested");
    const again = await runtime.accept({ id: "chat-cap", kind: "chat", team: "payments", text: "Refund the fare" });
    assert.equal(again.duplicate, true);
  } finally {
    runtime.stop();
    memory.close();
  }
});

test("the engineer handoff spend cap stalls the item", async () => {
  const workRoot = mkdtempSync(path.join(tmpdir(), "trio-cap-engineer-"));
  const memory = new SqliteTeamMemory(path.join(workRoot, "memory.db"));
  const engineer = await startContractServer({
    name: "engineer",
    description: "costly",
    skill: "build",
    requests: [],
    handle: (input) => ({
      ...engineerResult(input, { n: 0 }, { team: "payments", repository: "gwasan/trio" }),
      usage: { inputTokens: 1_000_000_000, outputTokens: 0 },
    }),
  });
  const runtime = new ChiefRuntime({
    config: { ...loadConfig(configDir, "payments"), spendCapUsd: 0.01 },
    memory,
    bedrock: new ScriptedBedrockClient(chiefDraftResponse),
    workRoot,
    engineerCardUrl: engineer.url,
    testerCardUrl: "http://127.0.0.1:9",
    runGate: async () => ({ ok: true, log: "", defer: true }),
    now: () => new Date("2026-12-16T03:00:00Z"),
    sleep: async () => undefined,
    schedule: () => ({ cancel() {} }),
  });
  try {
    const drafted = await runtime.accept({ id: "chat-1", kind: "chat", team: "payments", text: "Refund the fare" });
    assert.equal(drafted.stalled, undefined);
    const item = runtime.currentItem();
    assert.ok(item);
    assert.equal(item.state, "WaitingOwnerYes");
    const result = await runtime.accept({
      id: "yes-1",
      kind: "github",
      team: "payments",
      identifier: item.identifier,
      trigger: "owner_yes_spec",
    });
    assert.equal(result.stalled, true);
    assert.equal(runtime.currentItem()?.stalled, true);
    assert.equal(runtime.currentItem()?.state, "Building");
  } finally {
    runtime.stop();
    await engineer.close();
    memory.close();
  }
});

test("the draft tool rejects a renamed request name", async () => {
  const request = "Add validatePayment for a whole number of cents.";
  const workRoot = mkdtempSync(path.join(tmpdir(), "trio-lost-draft-"));
  const memory = new SqliteTeamMemory(path.join(workRoot, "memory.db"));
  const runtime = new ChiefRuntime({
    config: loadConfig(configDir, "payments"),
    memory,
    bedrock: new ScriptedBedrockClient((incoming): ConverseResponse => {
      const usedTool = incoming.messages.some((message) => message.content.some((part) => "toolResult" in part));
      if (usedTool || incoming.messages.length > 4) {
        return {
          stopReason: "end_turn",
          output: { message: { role: "assistant", content: [{ text: "done" }] } },
          usage: { inputTokens: 1, outputTokens: 1 },
        };
      }
      return {
        stopReason: "tool_use",
        output: {
          message: {
            role: "assistant",
            content: [
              {
                toolUse: {
                  toolUseId: "tool-lost",
                  name: "write_work_item",
                  input: {
                    why: "renamed the request",
                    checks: [
                      {
                        number: 1,
                        says: "ValidatePayment accepts a number of cents.",
                        test: "apps/payments/api/tests/check-1.test.ts",
                      },
                    ],
                  },
                },
              },
            ],
          },
        },
        usage: { inputTokens: 8, outputTokens: 24 },
      };
    }),
    workRoot,
    engineerCardUrl: "http://127.0.0.1:9",
    testerCardUrl: "http://127.0.0.1:9",
    runGate: async () => ({ ok: true, log: "", defer: true }),
    now: () => new Date("2026-12-16T03:00:00Z"),
    sleep: async () => undefined,
    schedule: () => ({ cancel() {} }),
  });
  try {
    const result = await runtime.accept({ id: "chat-lost", kind: "chat", team: "payments", text: request });
    assert.equal(result.stalled, true);
    const item = runtime.currentItem();
    assert.equal(item?.state, "Requested");
    assert.equal(item?.checks.length, 0);
    assert.equal(item?.why.includes("ValidatePayment"), false);
  } finally {
    runtime.stop();
    memory.close();
  }
});

test("an accepted engineer reply is finished by the agent report", async () => {
  const workRoot = mkdtempSync(path.join(tmpdir(), "trio-report-"));
  const memory = new SqliteTeamMemory(path.join(workRoot, "memory.db"));
  const engineer = await startAgent({
    name: "engineer",
    description: "reports over HTTP",
    skill: "build",
    handle: async (input) => {
      const task = input as { identifier?: string; reportUrl?: string };
      if (!task.reportUrl || !task.identifier) throw new Error("the task has no report URL");
      const reported = await fetch(task.reportUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          identifier: task.identifier,
          branch: `work/payments/${task.identifier}`,
          pullRequest: "https://github.com/gwasan/trio/pull/4",
          commit: "abc123def456",
        }),
      });
      if (!reported.ok) throw new Error(await reported.text());
      return { accepted: true };
    },
  });
  const runtime = new ChiefRuntime({
    config: loadConfig(configDir, "payments"),
    memory,
    bedrock: new ScriptedBedrockClient(chiefDraftResponse),
    workRoot,
    engineerCardUrl: engineer.url,
    testerCardUrl: "http://127.0.0.1:9",
    runGate: async () => ({ ok: true, log: "", defer: true }),
    now: () => new Date("2026-12-16T03:00:00Z"),
    sleep: async () => undefined,
    schedule: () => ({ cancel() {} }),
  });
  const events = await startEventServer(runtime, "test-secret");
  try {
    const drafted = await runtime.accept({ id: "chat-report", kind: "chat", team: "payments", text: "Refund the fare" });
    assert.equal(drafted.stalled, undefined);
    const item = runtime.currentItem();
    assert.ok(item);
    assert.equal(item.state, "WaitingOwnerYes");
    const result = await runtime.accept({
      id: "yes-report",
      kind: "github",
      team: "payments",
      identifier: item.identifier,
      trigger: "owner_yes_spec",
    });
    assert.equal(result.accepted, true);
    assert.equal(result.stalled, false);
    const built = runtime.currentItem();
    assert.equal(built?.state, "GateChecks");
    assert.equal(built?.branch, `work/payments/${item.identifier}`);
    assert.equal(built?.commit, "abc123def456");
  } finally {
    runtime.stop();
    await engineer.close();
    await events.close();
    memory.close();
  }
});

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { setLogger } from "@google/adk";

import { engineerResult, startContractServer, testerResult } from "../src/a2a/stub-server.js";
import { serveStatuses } from "./github-status-stub.js";
import { ChiefRuntime } from "../src/chief/runtime.js";
import { loadConfig } from "../src/config.js";
import { SqliteTeamMemory } from "../src/memory.js";
import { ScriptedBedrockClient, chiefDraftResponse } from "../src/model/fake-client.js";
import { readWorkItem } from "../src/work-item.js";

setLogger(null);

const configDir = fileURLToPath(new URL("../../config", import.meta.url));
const secret = "test-webhook-secret";
const ladder = [
  "openai.gpt-oss-20b-1:0",
  "qwen.qwen3-coder-30b-a3b-v1:0",
  "openai.gpt-oss-120b-1:0",
];

function sign(body: string): string {
  return "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
}

function callsFor(bedrock: ScriptedBedrockClient, role: string) {
  return bedrock.calls.filter((call) => call.system === `Role: ${role}`);
}

async function posted(port: number, pathname: string, body: string, headers: Record<string, string> = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
  return { status: response.status, body: (await response.json()) as { state?: string; error?: string; stalled?: boolean } };
}

test("a new work item starts on rung 0 after an earlier item stepped up", { timeout: 60_000 }, async () => {
  const workRoot = mkdtempSync(path.join(tmpdir(), "trio-rung-"));
  const memory = new SqliteTeamMemory(path.join(workRoot, "memory.db"));
  const sequence = { n: 0 };
  const engineer = await startContractServer({
    name: "engineer",
    description: "Stub engineer",
    skill: "build",
    requests: [],
    handle: (input) => engineerResult(input, sequence, { team: "payments", repository: "gwasan/trio" }),
  });
  const tester = await startContractServer({
    name: "tester",
    description: "Stub tester",
    skill: "test",
    requests: [],
    handle: (input) => testerResult(input, "pass", () => path.join(workRoot, "evidence.txt")),
  });
  const bedrock = new ScriptedBedrockClient(chiefDraftResponse);
  const { startEventServer } = await import("../src/server.js");
  const runtime = new ChiefRuntime({
    config: loadConfig(configDir, "payments"),
    memory,
    bedrock,
    workRoot,
    runGate: async () => ({ ok: true, log: "", defer: true }),
    engineerCardUrl: engineer.url,
    testerCardUrl: tester.url,
    now: () => new Date("2026-12-16T03:00:00Z"),
    sleep: async () => undefined,
    schedule: () => ({ cancel() {} }),
  });
  const server = await startEventServer(runtime, secret);
  const github = async (delivery: string, payload: unknown) => {
    const body = JSON.stringify(payload);
    return posted(server.port, "/events/github", body, {
      "x-hub-signature-256": sign(body),
      "x-github-delivery": delivery,
    });
  };
  try {
    await posted(server.port, "/team/payments/chat", JSON.stringify({ id: "chat-a", text: "First refund rule" }));
    const first = runtime.currentItem();
    assert.ok(first);
    await github("merge-a", {
      action: "closed",
      pull_request: { merged: true, head: { ref: `spec/payments/${first.identifier}` } },
    });
    assert.equal(callsFor(bedrock, "engineer").length, 0);
    assert.equal(runtime.modelId("engineer"), ladder[0]);
    await github("fail-a", {
      action: "completed",
      check_run: {
        name: "gate",
        conclusion: "failure",
        pull_requests: [{ head: { ref: `work/payments/${first.identifier}` } }],
      },
    });
    assert.equal(callsFor(bedrock, "engineer").length, 0);
    assert.equal(runtime.modelId("engineer"), ladder[1]);
    await github("cancel-a", {
      action: "submitted",
      review: { state: "changes_requested", body: "cancel" },
      pull_request: { head: { ref: `work/payments/${first.identifier}` } },
    });
    assert.equal(runtime.currentItem()?.state, "Cancelled");

    await posted(server.port, "/team/payments/chat", JSON.stringify({ id: "chat-b", text: "Second refund rule" }));
    const second = runtime.currentItem();
    assert.ok(second);
    assert.notEqual(second.identifier, first.identifier);
    await github("merge-b", {
      action: "closed",
      pull_request: { merged: true, head: { ref: `spec/payments/${second.identifier}` } },
    });
    assert.equal(runtime.modelId("engineer"), ladder[0]);
    assert.equal(callsFor(bedrock, "engineer").length, 0);
    assert.equal(runtime.modelId("engineer"), ladder[0]);
  } finally {
    runtime.stop();
    await server.close();
    await engineer.close();
    await tester.close();
    memory.close();
  }
});

test("a tester failure steps the engineer, and a pass does not", { timeout: 60_000 }, async () => {
  const workRoot = mkdtempSync(path.join(tmpdir(), "trio-step-"));
  const memory = new SqliteTeamMemory(path.join(workRoot, "memory.db"));
  const sequence = { n: 0 };
  let verdict: "pass" | "fail" = "fail";
  const engineer = await startContractServer({
    name: "engineer",
    description: "Stub engineer",
    skill: "build",
    requests: [],
    handle: (input) => engineerResult(input, sequence, { team: "payments", repository: "gwasan/trio" }),
  });
  const tester = await startContractServer({
    name: "tester",
    description: "Stub tester",
    skill: "test",
    requests: [],
    handle: (input) => testerResult(input, verdict, (commit) => path.join(workRoot, `${commit}.txt`)),
  });
  const bedrock = new ScriptedBedrockClient(chiefDraftResponse);
  const { startEventServer } = await import("../src/server.js");
  const runtime = new ChiefRuntime({
    config: loadConfig(configDir, "payments"),
    memory,
    bedrock,
    workRoot,
    runGate: async () => ({ ok: true, log: "", defer: true }),
    engineerCardUrl: engineer.url,
    testerCardUrl: tester.url,
    now: () => new Date("2026-12-16T03:00:00Z"),
    sleep: async () => undefined,
    schedule: () => ({ cancel() {} }),
  });
  const server = await startEventServer(runtime, secret);
  const github = async (delivery: string, payload: unknown) => {
    const body = JSON.stringify(payload);
    return posted(server.port, "/events/github", body, {
      "x-hub-signature-256": sign(body),
      "x-github-delivery": delivery,
    });
  };
  const stopStatuses = await serveStatuses();
  try {
    await posted(server.port, "/team/payments/chat", JSON.stringify({ id: "chat-c", text: "Show the outcome" }));
    const item = runtime.currentItem();
    assert.ok(item);
    const workRef = `work/payments/${item.identifier}`;
    await github("merge-c", {
      action: "closed",
      pull_request: { merged: true, head: { ref: `spec/payments/${item.identifier}` } },
    });
    assert.equal(callsFor(bedrock, "engineer").length, 0);
    assert.equal(runtime.modelId("engineer"), ladder[0]);
    await github("pass-c", {
      action: "completed",
      check_run: { name: "gate", conclusion: "success", pull_requests: [{ head: { ref: workRef } }] },
    });
    assert.equal(runtime.currentItem()?.state, "GateChecks");
    assert.equal(callsFor(bedrock, "tester").length, 0);
    assert.equal(callsFor(bedrock, "engineer").length, 0);
    assert.equal(runtime.modelId("engineer"), ladder[1]);
    assert.equal(runtime.modelId("tester"), ladder[1]);

    verdict = "pass";
    await github("pass-c2", {
      action: "completed",
      check_run: { name: "gate", conclusion: "success", pull_requests: [{ head: { ref: workRef } }] },
    });
    assert.equal(runtime.currentItem()?.state, "WaitingDeployYes");
    assert.equal(runtime.modelId("engineer"), ladder[1]);
    await github("owner-no", {
      action: "submitted",
      review: { state: "changes_requested", body: "Please adjust the copy" },
      pull_request: { head: { ref: workRef } },
    });
    assert.equal(callsFor(bedrock, "engineer").length, 0);
    assert.equal(runtime.modelId("engineer"), ladder[1]);
  } finally {
    await stopStatuses();
    runtime.stop();
    await server.close();
    await engineer.close();
    await tester.close();
    memory.close();
  }
});

test("a tester verdict for a different commit does not advance, and the file matches memory", { timeout: 60_000 }, async () => {
  const workRoot = mkdtempSync(path.join(tmpdir(), "trio-commit-"));
  const memory = new SqliteTeamMemory(path.join(workRoot, "memory.db"));
  const sequence = { n: 0 };
  const engineer = await startContractServer({
    name: "engineer",
    description: "Stub engineer",
    skill: "build",
    requests: [],
    handle: (input) => engineerResult(input, sequence, { team: "payments", repository: "gwasan/trio" }),
  });
  const tester = await startContractServer({
    name: "tester",
    description: "Stub tester",
    skill: "test",
    requests: [],
    handle: (input) => {
      const result = testerResult(input, "pass", () => path.join(workRoot, "wrong.txt"));
      return { ...result, commit: "deadbeefcaf0" };
    },
  });
  const bedrock = new ScriptedBedrockClient(chiefDraftResponse);
  const { startEventServer } = await import("../src/server.js");
  const runtime = new ChiefRuntime({
    config: loadConfig(configDir, "payments"),
    memory,
    bedrock,
    workRoot,
    runGate: async () => ({ ok: true, log: "", defer: true }),
    engineerCardUrl: engineer.url,
    testerCardUrl: tester.url,
    now: () => new Date("2026-12-16T03:00:00Z"),
    sleep: async () => undefined,
    schedule: () => ({ cancel() {} }),
  });
  const server = await startEventServer(runtime, secret);
  const github = async (delivery: string, payload: unknown) => {
    const body = JSON.stringify(payload);
    return posted(server.port, "/events/github", body, {
      "x-hub-signature-256": sign(body),
      "x-github-delivery": delivery,
    });
  };
  try {
    await posted(server.port, "/team/payments/chat", JSON.stringify({ id: "chat-d", text: "Lock the commit" }));
    const item = runtime.currentItem();
    assert.ok(item);
    const built = await github("merge-d", {
      action: "closed",
      pull_request: { merged: true, head: { ref: `spec/payments/${item.identifier}` } },
    });
    assert.equal(built.body.state, "GateChecks");
    const checked = await github("gate-d", {
      action: "completed",
      check_run: {
        name: "gate",
        conclusion: "success",
        pull_requests: [{ head: { ref: `work/payments/${item.identifier}` } }],
      },
    });
    assert.notEqual(checked.body.state, "WaitingDeployYes");
    const memoryItem = runtime.currentItem();
    assert.ok(memoryItem);
    assert.equal(memoryItem.stalled, true);
    assert.notEqual(memoryItem.state, "WaitingDeployYes");
    const file = readWorkItem(path.join(workRoot, "specs", "payments", `${memoryItem.identifier}.md`), memory);
    assert.equal(file.state, memoryItem.state);
    assert.equal(file.stalled, memoryItem.stalled);
    assert.equal(file.commit, memoryItem.commit);
  } finally {
    runtime.stop();
    await server.close();
    await engineer.close();
    await tester.close();
    memory.close();
  }
});

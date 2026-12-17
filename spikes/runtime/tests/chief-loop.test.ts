import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { setLogger } from "@google/adk";

import { engineerResult, startContractServer, testerResult } from "../src/a2a/stub-server.js";
import { serveStatuses } from "./github-status-stub.js";
import { ChiefRuntime, type WakeEvent } from "../src/chief/runtime.js";
import { loadConfig } from "../src/config.js";
import { SqliteTeamMemory } from "../src/memory.js";
import { ScriptedBedrockClient, chiefDraftResponse } from "../src/model/fake-client.js";
import { startEventServer } from "../src/server.js";
import type { WorkState } from "../src/state-machine.js";

setLogger(null);

const configDir = fileURLToPath(new URL("../../config", import.meta.url));
const secret = "test-webhook-secret";

function sign(body: string): string {
  return "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
}

async function post(port: number, pathname: string, body: string, headers: Record<string, string>) {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
  return { status: response.status, body: (await response.json()) as { duplicate?: boolean; state?: string; error?: string; stalled?: boolean } };
}

test("chief drafts a spec, hands it to the engineer and tester over A2A, and drives the machine", { timeout: 120_000 }, async () => {
  const workRoot = mkdtempSync(path.join(tmpdir(), "trio-chief-"));
  const evidenceDir = path.join(workRoot, "evidence");
  const memory = new SqliteTeamMemory(path.join(workRoot, "memory.db"));
  const engineerRequests: unknown[] = [];
  const testerRequests: unknown[] = [];
  const engineerSequence = { n: 0 };
  let verdict: "pass" | "fail" = "pass";
  const engineer = await startContractServer({
    name: "engineer",
    description: "Stub engineer. Task in, branch and pull request out.",
    skill: "build",
    requests: engineerRequests,
    handle: (input) => engineerResult(input, engineerSequence, { team: "payments", repository: "gwasan/trio" }),
  });
  const tester = await startContractServer({
    name: "tester",
    description: "Stub tester. Commit in, verdict and evidence out.",
    skill: "test",
    requests: testerRequests,
    handle: (input) =>
      testerResult(input, verdict, (commit, result) => {
        mkdirSync(evidenceDir, { recursive: true });
        const file = path.join(evidenceDir, `${commit}.txt`);
        writeFileSync(file, `commit=${commit}\nverdict=${result}\n`, "utf8");
        return file;
      }),
  });
  const bedrock = new ScriptedBedrockClient(chiefDraftResponse);
  const scheduled: Array<{ delay: number; callback: () => void }> = [];
  let cancelled = false;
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
    schedule: (callback, delay) => {
      scheduled.push({ delay, callback });
      return { cancel() { cancelled = true; } };
    },
  });
  const orders = new ChiefRuntime({
    config: loadConfig(configDir, "orders"),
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
  const identifierOf = () => {
    const item = runtime.currentItem();
    assert.ok(item);
    return item.identifier;
  };
  const github = async (delivery: string, payload: unknown) => {
    const body = JSON.stringify(payload);
    return post(server.port, "/events/github", body, {
      "x-hub-signature-256": sign(body),
      "x-github-delivery": delivery,
    });
  };
  const specRef = () => `spec/payments/${identifierOf()}`;
  const workRef = () => `work/payments/${identifierOf()}`;
  const stopStatuses = await serveStatuses();

  try {
    runtime.armScheduler(Date.parse("2026-12-16T03:00:00Z"));
    assert.equal(bedrock.calls.length, 0);
    assert.equal(scheduled.length, 1);
    assert.ok((scheduled[0]?.delay ?? 0) > 0);

    const chat = await post(
      server.port,
      "/team/payments/chat",
      JSON.stringify({ id: "chat-1", text: "Refuse a refund over the paid amount" }),
      {},
    );
    assert.equal(chat.status, 202);
    assert.equal(chat.body.state, "WaitingOwnerYes");
    const chiefCalls = bedrock.calls.filter((call) => call.modelId === "openai.gpt-oss-20b-1:0");
    assert.ok(chiefCalls.length >= 1);
    assert.ok(chiefCalls.some((call) => call.tools?.some((tool) => tool.name === "write_work_item")));
    assert.ok(chiefCalls.every((call) => call.region === "ap-southeast-2"));

    const item = runtime.currentItem();
    assert.ok(item);
    assert.equal(item.checks.length, 2);
    assert.ok(item.checks.every((check) => check.test.endsWith(".test.ts") && check.says.length > 0));
    const specPath = path.join(workRoot, "specs", "payments", `${item.identifier}.md`);
    const spec = readFileSync(specPath, "utf8");
    assert.match(spec, /state: "waiting-owner-yes"/);
    assert.match(spec, /screen: false/);
    assert.equal(spec.includes("retry_count"), false);
    assert.equal(spec.includes("checks_locked"), false);
    assert.match(spec, /check-1\.test\.ts/);

    const remembered = await memory.recall("payments", "refund");
    assert.equal(remembered.length, 1);
    assert.equal(orders.currentItem(), undefined);
    assert.deepEqual(await memory.recall("orders", "refund"), []);

    const duplicate = await post(
      server.port,
      "/team/payments/chat",
      JSON.stringify({ id: "chat-1", text: "Refuse a refund over the paid amount" }),
      {},
    );
    assert.equal(duplicate.body.duplicate, true);
    assert.equal(bedrock.calls.filter((call) => call.modelId === "openai.gpt-oss-20b-1:0").length, chiefCalls.length);

    const merged = await github("spec-merged", {
      action: "closed",
      pull_request: { merged: true, head: { ref: specRef() } },
    });
    assert.equal(merged.status, 202);
    assert.equal(runtime.currentItem()?.state, "GateChecks");
    assert.equal(engineerRequests.length, 1);
    const task = engineerRequests[0] as {
      taskFile: string;
      repository: string;
      team: string;
      identifier: string;
      testsRequired: string;
    };
    assert.match(task.testsRequired, /fails the gate/);
    assert.equal(task.team, "payments");
    assert.equal(task.repository, "gwasan/trio");
    assert.ok(task.taskFile.includes("specs/payments/"));
    assert.equal(runtime.currentItem()?.branch, `work/payments/${identifierOf()}`);
    assert.match(runtime.currentItem()?.pullRequest ?? "", /^https:\/\/github\.com\/gwasan\/trio\/pull\/\d+$/);
    assert.equal(runtime.currentItem()?.checksLocked, true);
    assert.throws(() => runtime.updateChecks([{ number: 1, says: "weaker", test: "apps/payments/api/tests/check-1.test.ts" }]), /locked/);

    const failedGate = await github("gate-fail-1", {
      action: "completed",
      check_run: { name: "gate", conclusion: "failure", pull_requests: [{ head: { ref: workRef() } }] },
    });
    assert.equal(failedGate.status, 202);
    assert.equal(runtime.currentItem()?.retryCount, 1);
    assert.equal(runtime.currentItem()?.state, "GateChecks");
    assert.equal(engineerRequests.length, 2);
    assert.equal(runtime.modelId("engineer"), "qwen.qwen3-coder-30b-a3b-v1:0");
    assert.equal(runtime.modelId("chief_of_staff"), "openai.gpt-oss-20b-1:0");
    assert.equal(bedrock.calls.filter((call) => call.system === "Role: engineer" || call.system === "Role: tester").length, 0);

    await github("gate-fail-2", {
      action: "completed",
      check_run: { name: "gate", conclusion: "failure", pull_requests: [{ head: { ref: workRef() } }] },
    });
    assert.equal(runtime.currentItem()?.retryCount, 2);
    assert.equal(engineerRequests.length, 3);

    await github("gate-fail-3", {
      action: "completed",
      check_run: { name: "gate", conclusion: "failure", pull_requests: [{ head: { ref: workRef() } }] },
    });
    assert.equal(runtime.currentItem()?.state, "Escalated");
    assert.equal(runtime.currentItem()?.retryCount, 2);
    assert.equal(engineerRequests.length, 3);
    assert.equal(runtime.modelId("engineer"), "openai.gpt-oss-120b-1:0");

    await github("send-back-1", {
      action: "submitted",
      review: { state: "changes_requested", body: "send back" },
      pull_request: { head: { ref: workRef() } },
    });
    assert.equal(runtime.currentItem()?.retryCount, 0);
    assert.equal(runtime.currentItem()?.state, "GateChecks");
    assert.equal(engineerRequests.length, 4);

    verdict = "fail";
    await github("gate-pass-1", {
      action: "completed",
      check_run: { name: "gate", conclusion: "success", pull_requests: [{ head: { ref: workRef() } }] },
    });
    assert.equal(testerRequests.length, 1);
    const testerTask = testerRequests[0] as { commit: string; checks: Array<{ says: string; test: string }> };
    assert.match(testerTask.commit, /^[0-9a-f]{12}$/);
    assert.equal(testerTask.checks[0]?.says, item.checks[0]?.says);
    assert.equal(runtime.currentItem()?.retryCount, 1);
    assert.equal(runtime.currentItem()?.state, "GateChecks");
    assert.equal(runtime.modelId("tester"), "qwen.qwen3-coder-30b-a3b-v1:0");
    assert.equal(engineerRequests.length, 5);
    assert.match(runtime.journal.join("\n"), /GateChecks -> Testing/);
    assert.match(runtime.journal.join("\n"), /Testing -> Building/);

    verdict = "pass";
    await github("gate-pass-2", {
      action: "completed",
      check_run: { name: "gate", conclusion: "success", pull_requests: [{ head: { ref: workRef() } }] },
    });
    assert.equal(runtime.currentItem()?.state, "WaitingDeployYes");
    assert.equal(runtime.currentItem()?.verdict, "pass");
    const evidence = runtime.currentItem()?.evidence?.[0];
    assert.ok(evidence);
    assert.match(readFileSync(evidence, "utf8"), new RegExp(`commit=${runtime.currentItem()?.commit}`));
    const retryBeforeOwnerNo = runtime.currentItem()?.retryCount;

    await github("deploy-no", {
      action: "submitted",
      review: { state: "changes_requested", body: "Please adjust the copy" },
      pull_request: { head: { ref: workRef() } },
    });
    assert.equal(runtime.currentItem()?.retryCount, retryBeforeOwnerNo);
    assert.equal(runtime.currentItem()?.state, "GateChecks");
    assert.equal(runtime.modelId("engineer"), "openai.gpt-oss-120b-1:0");

    await github("gate-pass-3", {
      action: "completed",
      check_run: { name: "gate", conclusion: "success", pull_requests: [{ head: { ref: workRef() } }] },
    });
    assert.equal(runtime.currentItem()?.state, "WaitingDeployYes");

    await github("deploy-yes", {
      action: "closed",
      pull_request: { merged: true, head: { ref: workRef() } },
    });
    assert.equal(runtime.currentItem()?.state, "Deployed");

    await github("prod-fail", {
      action: "completed",
      workflow_run: {
        name: "production-check",
        conclusion: "failure",
        display_title: `payments/${identifierOf()}`,
      },
    });
    assert.equal(runtime.currentItem()?.state, "Escalated");
    assert.equal(runtime.currentItem()?.retryCount, retryBeforeOwnerNo);
    assert.equal(runtime.modelId("tester"), "qwen.qwen3-coder-30b-a3b-v1:0");

    await github("send-back-2", {
      action: "submitted",
      review: { state: "changes_requested", body: "send back" },
      pull_request: { head: { ref: workRef() } },
    });
    assert.equal(runtime.currentItem()?.retryCount, 0);

    await github("gate-pass-4", {
      action: "completed",
      check_run: { name: "gate", conclusion: "success", pull_requests: [{ head: { ref: workRef() } }] },
    });
    await github("deploy-yes-2", {
      action: "closed",
      pull_request: { merged: true, head: { ref: workRef() } },
    });
    const verified = await github("prod-pass", {
      action: "completed",
      workflow_run: {
        name: "production-check",
        conclusion: "success",
        display_title: `payments/${identifierOf()}`,
      },
    });
    assert.equal(verified.status, 202);
    assert.equal(runtime.currentItem()?.state, "Verified");
    const visited = new Set<WorkState>();
    for (const line of runtime.journal) {
      const match = /: (\w+) -> (\w+)/.exec(line);
      if (match?.[1] && match?.[2]) {
        visited.add(match[1] as WorkState);
        visited.add(match[2] as WorkState);
      }
    }
    for (const state of [
      "Requested",
      "SpecDrafted",
      "WaitingOwnerYes",
      "Building",
      "GateChecks",
      "Testing",
      "WaitingDeployYes",
      "Deployed",
      "Escalated",
      "Verified",
    ] as const) {
      assert.ok(visited.has(state), `journal never saw ${state}`);
    }
    assert.match(runtime.journal[0] ?? "", /^move payments-20261216-01: Requested -> SpecDrafted$/);
    const drafts = (calls: typeof bedrock.calls) =>
      calls.filter((call) => call.tools?.some((tool) => tool.name === "write_work_item"));
    assert.equal(drafts(bedrock.calls).length, drafts(chiefCalls).length);
    assert.ok(drafts(bedrock.calls).every((call) => call.modelId === "openai.gpt-oss-20b-1:0"));
  } finally {
    await stopStatuses();
    runtime.stop();
    orders.stop();
    assert.equal(cancelled, true);
    await server.close();
    await engineer.close();
    await tester.close();
    memory.close();
  }
});

test("a schedule tick is what starts the chief, and a cancel ends the item", { timeout: 60_000 }, async () => {
  const workRoot = mkdtempSync(path.join(tmpdir(), "trio-schedule-"));
  const memory = new SqliteTeamMemory(path.join(workRoot, "memory.db"));
  const bedrock = new ScriptedBedrockClient(chiefDraftResponse);
  const timers: Array<{ delay: number; callback: () => void }> = [];
  const runtime = new ChiefRuntime({
    config: loadConfig(configDir, "payments"),
    memory,
    bedrock,
    workRoot,
    runGate: async () => ({ ok: true, log: "", defer: true }),
    engineerCardUrl: "http://127.0.0.1:9",
    testerCardUrl: "http://127.0.0.1:9",
    now: () => new Date("2026-12-16T03:00:00Z"),
    sleep: async () => undefined,
    schedule: (callback, delay) => {
      timers.push({ delay, callback });
      return { cancel() {} };
    },
  });
  try {
    runtime.armScheduler(0);
    assert.equal(bedrock.calls.length, 0);
    assert.equal(timers.length, 1);
    timers[0]?.callback();
    await runtime.flush();
    assert.equal(runtime.wakes[0]?.kind, "schedule");
    assert.equal(runtime.currentItem()?.state, "WaitingOwnerYes");
    assert.ok(bedrock.calls.length > 0);

    const callsAfterSchedule = bedrock.calls.length;
    runtime.restore({
      identifier: "payments-20261216-02",
      team: "payments",
      name: "cancel-me",
      state: "Requested",
      retryCount: 0,
      stalled: false,
      why: "Cancel this",
      checks: [],
      checksLocked: false,
    });
    const cancel: WakeEvent = {
      id: "cancel-1",
      kind: "github",
      team: "payments",
      identifier: "payments-20261216-02",
      trigger: "cancel",
    };
    const result = await runtime.accept(cancel);
    assert.equal(result.state, "Cancelled");
    assert.equal(bedrock.calls.length, callsAfterSchedule);
  } finally {
    runtime.stop();
    memory.close();
  }
});

test("a model outage stalls the item in place and does not step the ladder", { timeout: 30_000 }, async () => {
  const workRoot = mkdtempSync(path.join(tmpdir(), "trio-stall-"));
  const memory = new SqliteTeamMemory(path.join(workRoot, "memory.db"));
  const sleeps: number[] = [];
  const bedrock = new ScriptedBedrockClient(() => {
    throw new Error("bedrock unavailable");
  });
  const runtime = new ChiefRuntime({
    config: loadConfig(configDir, "payments"),
    memory,
    bedrock,
    workRoot,
    runGate: async () => ({ ok: true, log: "", defer: true }),
    engineerCardUrl: "http://127.0.0.1:9",
    testerCardUrl: "http://127.0.0.1:9",
    now: () => new Date("2026-12-16T03:00:00Z"),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    schedule: () => ({ cancel() {} }),
  });
  try {
    const result = await runtime.accept({
      id: "chat-down",
      kind: "chat",
      team: "payments",
      text: "Refuse a refund over the paid amount",
    });
    assert.equal(result.stalled, true);
    assert.equal(result.state, "Requested");
    assert.equal(runtime.currentItem()?.stalled, true);
    assert.equal(runtime.modelId("chief_of_staff"), "openai.gpt-oss-20b-1:0");
    assert.ok(bedrock.calls.length >= 3);
    assert.ok(sleeps.length >= 2);
    assert.ok(sleeps[1]! > sleeps[0]!);
  } finally {
    runtime.stop();
    memory.close();
  }
});

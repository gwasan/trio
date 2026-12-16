import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { ChiefRuntime } from "../src/chief/runtime.js";
import { loadConfig } from "../src/config.js";
import { parseGithubWebhook, verifyGithubSignature } from "../src/github.js";
import { SqliteTeamMemory } from "../src/memory.js";
import { ScriptedBedrockClient } from "../src/model/fake-client.js";
import { DueScheduler, nodeSchedule, type ScheduledRoutine } from "../src/scheduler.js";
import { startEventServer } from "../src/server.js";

const configDir = fileURLToPath(new URL("../../config", import.meta.url));
const secret = "test-webhook-secret";

function sign(body: string): string {
  return "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
}

test("signature check accepts the body that was signed and rejects anything else", () => {
  const body = Buffer.from('{"ok":true}');
  assert.equal(verifyGithubSignature(body, sign(body.toString("utf8")), secret), true);
  assert.equal(verifyGithubSignature(body, sign('{"ok":false}'), secret), false);
  assert.equal(verifyGithubSignature(body, "sha256=abcd", secret), false);
  assert.equal(verifyGithubSignature(body, undefined, secret), false);
});

test("github payloads map onto the work triggers, and a ping does not", () => {
  assert.deepEqual(
    parseGithubWebhook({
      action: "closed",
      pull_request: { merged: true, head: { ref: "spec/payments/payments-20261216-01" } },
    }),
    { team: "payments", identifier: "payments-20261216-01", trigger: "owner_yes_spec" },
  );
  assert.deepEqual(
    parseGithubWebhook({
      action: "completed",
      check_run: {
        name: "gate",
        conclusion: "failure",
        pull_requests: [{ head: { ref: "work/payments/payments-20261216-01" } }],
      },
    }),
    { team: "payments", identifier: "payments-20261216-01", trigger: "gate_fail" },
  );
  assert.deepEqual(
    parseGithubWebhook({
      action: "submitted",
      review: { state: "changes_requested", body: "send back" },
      pull_request: { head: { ref: "work/orders/orders-20261216-01" } },
    }),
    { team: "orders", identifier: "orders-20261216-01", trigger: "send_back" },
  );
  assert.equal(parseGithubWebhook({ zen: "keep it logically awesome" }), null);
});

test("the scheduler arms one timer and does not call back until that timer fires", () => {
  const timers: Array<{ delay: number; fire: () => void; cancelled: boolean }> = [];
  const scheduler = new DueScheduler((callback, delay) => {
    const timer = { delay, fire: callback, cancelled: false };
    timers.push(timer);
    return { cancel() { timer.cancelled = true; } };
  });
  const woken: string[] = [];
  const routines: ScheduledRoutine[] = [
    { name: "morning-check", team: "payments", dueAt: 60_000, everyMs: 60_000 },
  ];
  scheduler.arm(routines, (routine) => woken.push(routine.name), 0);
  assert.equal(woken.length, 0);
  assert.equal(timers.length, 1);
  assert.equal(timers[0]?.delay, 60_000);
  timers[0]?.fire();
  assert.deepEqual(woken, ["morning-check"]);
  assert.equal(timers.length, 2);
  assert.equal(timers[1]?.delay, 60_000);
  assert.equal(timers[1]?.cancelled, false);
  scheduler.stop();
  assert.equal(timers[1]?.cancelled, true);
});

test("a monthly routine caps the timer and does not fire early or poll", () => {
  const maxDelay = 2_147_483_647;
  const monthMs = 43_200 * 60_000;
  const timers: Array<{ delay: number; fire: () => void }> = [];
  let arms = 0;
  const scheduler = new DueScheduler((callback, delay) => {
    arms += 1;
    if (arms > 3) throw new Error(`scheduler polled: ${arms} arms`);
    const timer = { delay, fire: callback };
    timers.push(timer);
    return { cancel() {} };
  });
  const woken: string[] = [];
  scheduler.arm(
    [{ name: "monthly", team: "payments", dueAt: monthMs, everyMs: monthMs }],
    (routine) => woken.push(routine.name),
    0,
  );
  assert.equal(arms, 1);
  assert.equal(timers[0]?.delay, maxDelay);
  timers[0]?.fire();
  assert.deepEqual(woken, []);
  assert.equal(arms, 2);
  assert.equal(timers[1]?.delay, monthMs - maxDelay);
  timers[1]?.fire();
  assert.deepEqual(woken, ["monthly"]);
  assert.equal(arms, 3);
  assert.equal(timers[2]?.delay, maxDelay);
  scheduler.stop();
});

test("nodeSchedule rejects a delay above the 32-bit cap without arming a timer", () => {
  const capped = nodeSchedule(() => undefined, 2_147_483_647);
  capped.cancel();
  assert.throws(() => nodeSchedule(() => undefined, 2_147_483_648), /exceeds 2147483647/);
  assert.throws(() => nodeSchedule(() => undefined, Number.POSITIVE_INFINITY), /exceeds/);
});

test("runtime source does not poll with setInterval and does not use a model gateway", () => {
  const srcDir = fileURLToPath(new URL("../../src", import.meta.url));
  const files: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts")) files.push(full);
    }
  };
  walk(srcDir);
  const source = files.map((file) => readFileSync(file, "utf8")).join("\n");
  const configRoot = fileURLToPath(new URL("../../config", import.meta.url));
  const configFiles: string[] = [];
  const walkConfig = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walkConfig(full);
      else configFiles.push(full);
    }
  };
  walkConfig(configRoot);
  const configSource = configFiles.map((file) => readFileSync(file, "utf8")).join("\n");
  const combined = `${source}\n${configSource}`;
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const calls = text.match(/\bsetTimeout\s*\(/g) ?? [];
    if (file.endsWith(`${path.sep}scheduler.ts`)) {
      assert.deepEqual(calls, ["setTimeout("], file);
      const dueScheduler = text.split("export class DueScheduler")[1] ?? "";
      assert.equal(/\bsetTimeout\s*\(/.test(dueScheduler), false);
    } else {
      assert.deepEqual(calls, [], file);
    }
  }
  assert.equal(source.includes("setInterval"), false);
  for (const host of ["openrouter", "portkey", "litellm", "openai.com", "groq.com", "together.ai", "together.xyz"]) {
    assert.equal(combined.includes(host), false, host);
  }
});

test("agents stay idle until a signed github delivery or a chat post", async () => {
  const workRoot = mkdtempSync(path.join(tmpdir(), "trio-events-"));
  const memory = new SqliteTeamMemory(path.join(workRoot, "memory.db"));
  const bedrock = new ScriptedBedrockClient(() => {
    throw new Error("model must not be called for a github wake");
  });
  const runtime = new ChiefRuntime({
    config: loadConfig(configDir, "payments"),
    memory,
    bedrock,
    workRoot,
    engineerCardUrl: "http://127.0.0.1:9",
    testerCardUrl: "http://127.0.0.1:9",
    now: () => new Date("2026-12-16T00:00:00Z"),
    sleep: async () => undefined,
    schedule: () => ({ cancel() {} }),
  });
  runtime.armScheduler(0);
  assert.equal(runtime.wakes.length, 0);
  assert.equal(bedrock.calls.length, 0);
  const server = await startEventServer(runtime, secret);
  try {
    const unsigned = await fetch(`http://127.0.0.1:${server.port}/events/github`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-github-delivery": "delivery-1" },
      body: "{}",
    });
    assert.equal(unsigned.status, 401);
    assert.equal(runtime.wakes.length, 0);

    const payload = JSON.stringify({
      action: "closed",
      pull_request: { merged: true, head: { ref: "spec/orders/orders-20261216-01" } },
    });
    const otherTeam = await fetch(`http://127.0.0.1:${server.port}/events/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": sign(payload),
        "x-github-delivery": "delivery-2",
      },
      body: payload,
    });
    assert.equal(otherTeam.status, 202);
    const otherBody = (await otherTeam.json()) as { ignored?: boolean };
    assert.equal(otherBody.ignored, true);
    assert.equal(runtime.wakes.length, 0);

    const ours = JSON.stringify({
      action: "closed",
      pull_request: { merged: true, head: { ref: "spec/payments/payments-20261216-01" } },
    });
    const first = await fetch(`http://127.0.0.1:${server.port}/events/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": sign(ours),
        "x-github-delivery": "delivery-3",
      },
      body: ours,
    });
    assert.equal(first.status, 202);
    assert.equal(runtime.wakes.length, 1);
    assert.equal(runtime.wakes[0]?.kind, "github");
    assert.equal(bedrock.calls.length, 0);

    const duplicate = await fetch(`http://127.0.0.1:${server.port}/events/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": sign(ours),
        "x-github-delivery": "delivery-3",
      },
      body: ours,
    });
    const duplicateBody = (await duplicate.json()) as { duplicate?: boolean };
    assert.equal(duplicateBody.duplicate, true);
    assert.equal(runtime.wakes.length, 1);
  } finally {
    runtime.stop();
    await server.close();
    memory.close();
  }
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";

import { inLoopGatePlugin } from "../src/in-loop-gate-plugin.ts";
import { attachProductGate } from "../src/product-gate.ts";

type Prompt = { path: { id: string }; body: { parts: { type: string; text: string }[] } };
type Hooks = { event: (input: { event: unknown }) => Promise<void> };

async function load(root: string, directory: string, client?: unknown): Promise<Hooks> {
  const pluginPath = join(root, "plugin.mjs");
  writeFileSync(pluginPath, inLoopGatePlugin());
  const loaded = await import(pathToFileURL(pluginPath).href) as { TrioInLoopGate: (input: { directory: string; client?: unknown }) => Promise<Hooks> };
  return loaded.TrioInLoopGate({ directory, ...(client === undefined ? {} : { client }) });
}

function recorder(prompts: Prompt[]): unknown {
  return { session: { promptAsync: async (prompt: Prompt) => { prompts.push(prompt); return {}; } } };
}

const step = (type: string, sessionID: string, reason?: string) =>
  ({ event: { type: "message.part.updated", properties: { part: { type, sessionID, ...(reason === undefined ? {} : { reason }) } } } });

const status = (type: string, sessionID: string) =>
  ({ event: { type: "session.status", properties: { sessionID, status: { type } } } });

async function turn(hooks: Hooks, sessionID: string, reason = "stop"): Promise<void> {
  await hooks.event(status("busy", sessionID));
  await hooks.event(step("step-start", sessionID));
  await hooks.event(step("step-finish", sessionID, reason));
}

async function idle(hooks: Hooks, sessionID: string): Promise<void> {
  await hooks.event(status("busy", sessionID));
  await hooks.event(status("idle", sessionID));
  await hooks.event({ event: { type: "session.idle", properties: { sessionID } } });
}

async function withGate(body: (fixture: { root: string; gate: (lines: readonly string[], status: number) => void; runs: () => number; log: () => { ok: boolean; surfaced: boolean }[] }) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "trio-hook-feedback-"));
  try {
    mkdirSync(join(root, "scripts"));
    spawnSync("git", ["init", "-q"], { cwd: root });
    writeFileSync(join(root, "runs.txt"), "");
    await body({
      root,
      gate: (lines, exit) => writeFileSync(join(root, "scripts", "trio-product-gate.mjs"), [
        "import { appendFileSync } from 'node:fs';",
        "appendFileSync(new URL('../runs.txt', import.meta.url), 'r');",
        "console.log(" + JSON.stringify(["trio-product-gate: summary", ...lines].join("\n")) + ");",
        "process.exit(" + String(exit) + ");",
        "",
      ].join("\n")),
      runs: () => readFileSync(join(root, "runs.txt"), "utf8").length,
      log: () => readFileSync(join(root, ".git", "trio-in-loop-gate.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { ok: boolean; surfaced: boolean }),
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("the recorded PR 8 gate failure is sent to the builder session when the builder stops", async () => {
  const root = mkdtempSync(join(tmpdir(), "trio-hook-replay-"));
  try {
    const extracted = spawnSync("tar", ["-xzf", join(import.meta.dirname, "fixtures/pr8-bc638e6.tar.gz"), "-C", root], { encoding: "utf8" });
    assert.equal(extracted.status, 0, extracted.stderr);
    const checkout = join(root, "pr8-bc638e6");
    symlinkSync(join(import.meta.dirname, "../../../node_modules"), join(checkout, "apps/truecontact-web/node_modules"), "dir");
    attachProductGate(checkout, "turborepo");
    spawnSync("git", ["init", "-q", "-b", "main"], { cwd: checkout });
    writeFileSync(join(checkout, ".git", "trio-acceptance.json"), JSON.stringify({ ids: ["AC1"] }) + "\n");
    const prompts: Prompt[] = [];
    const hooks = await load(root, checkout, recorder(prompts));
    await turn(hooks, "builder");
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0]?.path.id, "builder");
    assert.match(prompts[0]?.body.parts[0]?.text ?? "", /Fix: acceptance criterion has no journey: AC1/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a stop runs the gate once even though the session then goes busy and idle", async () => {
  await withGate(async (fixture) => {
    fixture.gate(["Fix: one"], 1);
    const prompts: Prompt[] = [];
    const hooks = await load(fixture.root, fixture.root, recorder(prompts));
    await turn(hooks, "builder");
    await idle(hooks, "builder");
    assert.equal(fixture.runs(), 1);
    assert.equal(prompts.length, 1);
    assert.deepEqual(fixture.log().map((entry) => [entry.ok, entry.surfaced]), [[false, true]]);
  });
});

test("feedback stops when the same failure repeats and never exceeds two prompts in a run", async () => {
  await withGate(async (fixture) => {
    const prompts: Prompt[] = [];
    const hooks = await load(fixture.root, fixture.root, recorder(prompts));
    fixture.gate(["Fix: one"], 1);
    await turn(hooks, "builder");
    await turn(hooks, "builder");
    assert.equal(prompts.length, 1);
    fixture.gate(["Fix: two"], 1);
    await turn(hooks, "builder");
    fixture.gate(["Fix: three"], 1);
    await turn(hooks, "builder");
    assert.equal(prompts.length, 2);
    assert.equal(fixture.runs(), 4);
  });
});

test("a passing gate, a step that continues with tools, and a child session send nothing to the builder", async () => {
  await withGate(async (fixture) => {
    const prompts: Prompt[] = [];
    const hooks = await load(fixture.root, fixture.root, recorder(prompts));
    fixture.gate(["Fix: one"], 1);
    await turn(hooks, "builder", "tool-calls");
    await hooks.event({ event: { type: "session.created", properties: { info: { id: "child", parentID: "builder" } } } });
    await turn(hooks, "child");
    await idle(hooks, "child");
    assert.equal(fixture.runs(), 0);
    fixture.gate(["pass"], 0);
    await turn(hooks, "builder");
    assert.equal(fixture.runs(), 1);
    assert.equal(prompts.length, 0);
  });
});

test("a session that refuses the prompt leaves the failure in the log for the outer loop", async () => {
  await withGate(async (fixture) => {
    fixture.gate(["Fix: one"], 1);
    const refused = await load(fixture.root, fixture.root, { session: { promptAsync: async () => ({ error: { name: "BadRequest" } }) } });
    await turn(refused, "builder");
    const broken = await load(fixture.root, fixture.root, { session: { promptAsync: async () => { throw new Error("closed"); } } });
    await turn(broken, "builder");
    const missing = await load(fixture.root, fixture.root);
    await turn(missing, "builder");
    assert.deepEqual(fixture.log().map((entry) => [entry.ok, entry.surfaced]), [[false, false], [false, false], [false, false]]);
  });
});

test("the gate runs with Node when the plugin host is not Node, so a failing product is not recorded as passing", async () => {
  await withGate(async (fixture) => {
    fixture.gate(["Fix: one"], 1);
    const host = join(fixture.root, "host");
    writeFileSync(host, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const nodePath = process.execPath;
    const prompts: Prompt[] = [];
    try {
      process.execPath = host;
      const hooks = await load(fixture.root, fixture.root, recorder(prompts));
      await turn(hooks, "builder");
    } finally {
      process.execPath = nodePath;
    }
    assert.deepEqual(fixture.log().map((entry) => entry.ok), [false]);
    assert.equal(fixture.runs(), 1);
    assert.equal(prompts.length, 1);
  });
});

test("a gate that exits zero without reporting a summary is not recorded as passing", async () => {
  await withGate(async (fixture) => {
    writeFileSync(join(fixture.root, "scripts", "trio-product-gate.mjs"), "process.exit(0);\n");
    const hooks = await load(fixture.root, fixture.root, recorder([]));
    await turn(hooks, "builder");
    assert.deepEqual(fixture.log().map((entry) => entry.ok), [false]);
  });
});

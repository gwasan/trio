import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { openTeamStore } from "../../team-store/src/index.ts";
import { deployCard } from "../src/cards.ts";
import { handleChat, handleSelect } from "../src/engine.ts";
import { generateProduct } from "../src/generate.ts";
import { recordLoopHealthAttempt, readLoopHealthRecords } from "../src/loop-health.ts";
import { toolLoopDriver } from "../src/tool-loop-driver.ts";
import "./fixture-browser-checkers.ts";

function restore(saved: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
}

test("a cost cap that stops a tool-loop attempt records that attempt as aborted", async () => {
  const root = mkdtempSync(join(tmpdir(), "trio-cap-attempt-"));
  const saved = { ...process.env };
  try {
    const teamDir = join(root, "team");
    const worktree = join(root, "work");
    const control = join(root, "control");
    mkdirSync(teamDir);
    mkdirSync(worktree);
    mkdirSync(control);
    writeFileSync(join(control, "cap-reached.json"), JSON.stringify({ reason: "cap" }) + "\n");
    process.env.TRIO_TEAM_DIR = teamDir;
    process.env.TRIO_COST_CONTROL_DIR = control;
    const result = await toolLoopDriver.run({
      worktree,
      system: "Stay inside the worktree.",
      brief: "Write notes.",
      converse: async () => ({ text: "done", toolCalls: [], stopReason: "end_turn" }),
      evaluateGates: async () => ({ ok: false, output: "Fix: the gate was not the stop." }),
    });
    assert.equal(result.ok, false);
    const records = readLoopHealthRecords(teamDir);
    assert.equal(records.length > 0, true, JSON.stringify(records));
    assert.equal(records.every((record) => record.gateResult === "aborted" && record.outcome === "aborted"), true, JSON.stringify(records));
  } finally {
    restore(saved);
    rmSync(root, { recursive: true, force: true });
  }
});

test("a cost cap that returns before the next gate still writes an aborted record", async () => {
  const root = mkdtempSync(join(tmpdir(), "trio-cap-before-gate-"));
  const saved = { ...process.env };
  try {
    const teamDir = join(root, "team");
    const worktree = join(root, "work");
    const control = join(root, "control");
    mkdirSync(teamDir);
    mkdirSync(worktree);
    mkdirSync(control);
    process.env.TRIO_TEAM_DIR = teamDir;
    process.env.TRIO_COST_CONTROL_DIR = control;
    let gates = 0;
    const result = await toolLoopDriver.run({
      worktree,
      system: "Stay inside the worktree.",
      brief: "Write notes.",
      converse: async () => ({ text: "done", toolCalls: [], stopReason: "end_turn" }),
      evaluateGates: async () => {
        gates += 1;
        writeFileSync(join(control, "cap-reached.json"), JSON.stringify({ reason: "cap" }) + "\n");
        return { ok: false, output: "Fix: first gate failed." };
      },
    });
    assert.equal(result.ok, false);
    assert.equal(gates, 1);
    const records = readLoopHealthRecords(teamDir);
    assert.equal(records.some((record) => record.gateResult === "aborted" && record.outcome === "aborted"), true, JSON.stringify(records));
  } finally {
    restore(saved);
    rmSync(root, { recursive: true, force: true });
  }
});

test("a generation throw records an aborted loop-health attempt", async () => {
  const root = mkdtempSync(join(tmpdir(), "trio-generate-throw-"));
  const saved = { ...process.env };
  try {
    const checkout = join(root, "checkout");
    const teamDir = join(root, "team");
    mkdirSync(checkout);
    mkdirSync(teamDir);
    writeFileSync(join(checkout, "README.md"), "shop\n");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: checkout });
    execFileSync("git", ["-c", "user.name=seed", "-c", "user.email=seed@localhost", "add", "."], { cwd: checkout });
    execFileSync("git", ["-c", "user.name=seed", "-c", "user.email=seed@localhost", "commit", "-q", "-m", "seed"], { cwd: checkout });
    process.env.TRIO_BUILDER_DRIVER = "tool-loop";
    delete process.env.TRIO_COST_CONTROL_DIR;
    const result = await generateProduct({
      checkout,
      team: "team-a",
      teamDir,
      title: "Add a lookup",
      provider: {
        id: "openai-compatible",
        modelId: "stub",
        complete: async () => "",
        converseTools: async () => { throw new Error("Fix: the builder session threw."); },
      },
    });
    assert.equal(result.ok, false, result.detail);
    const records = readLoopHealthRecords(teamDir);
    assert.equal(records.some((record) => record.gateResult === "aborted" && record.outcome === "aborted"), true, result.detail + "\n" + JSON.stringify(records));
  } finally {
    restore(saved);
    rmSync(root, { recursive: true, force: true });
  }
});

function seedProof(teamDir: string, taskId: string): void {
  const commit = "b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3";
  const proofDir = join(teamDir, "proof", commit);
  mkdirSync(proofDir, { recursive: true });
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Buffer.alloc(120, 1)]);
  writeFileSync(join(proofDir, "journey.webm"), Buffer.from([0x1a, 0x45, 0xdf, 0xa3, ...Buffer.alloc(120, 2)]));
  writeFileSync(join(proofDir, "ac1-desktop.png"), png);
  writeFileSync(join(proofDir, "ac1-390.png"), png);
  writeFileSync(join(proofDir, "ac1-trace.zip"), Buffer.from([0x50, 0x4b, 0x03, 0x04, ...Buffer.alloc(120, 3)]));
  writeFileSync(join(proofDir, "manifest.json"), JSON.stringify({
    commit,
    commits: {},
    criteria: ["The lookup route returns the record"],
    recording: "journey.webm",
    shots: [{ criterion: "The lookup route returns the record", journey: "tests/lookup.spec.ts", passed: true, desktop: "ac1-desktop.png", mobile: "ac1-390.png", trace: "ac1-trace.zip" }],
    files: {},
  }));
  writeFileSync(join(teamDir, "proof", "task-" + taskId + ".json"), JSON.stringify({ commit, criteria: ["The lookup route returns the record"] }));
  recordLoopHealthAttempt({ teamDir, attempt: 1, gateOk: true, output: "gate passed" });
}

test("a local merge records the loop-health outcome as merged", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-local-merge-health-"));
  const store = openTeamStore({ team: "team-a", dataDir });
  const saved = { ...process.env };
  try {
    process.env.TRIO_DELIVERY_MODE = "local";
    const teamDir = dirname(store.file);
    const taskId = "task-merge-1";
    store.upsertTask({ id: taskId, title: "Add lookup", status: "qa-passed", issueUrl: "", pullUrl: "local://example/shop/pull/abc", qaVerdict: "pass", qaEvidence: "[]" });
    const card = deployCard("deploy-merge-1", taskId);
    store.appendMessage({ bot: "chief-of-staff", role: "assistant", text: "Quality Assurance passed.", blocks: [{ kind: "option-card", payload: card }] });
    seedProof(teamDir, taskId);
    await handleSelect({ team: "team-a", store, dataDir, targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }] }, "chief-of-staff", { cardId: card.id, optionIds: ["merge-deploy"] });
    assert.equal(store.listTasks().find((item) => item.id === taskId)?.status, "deployed");
    assert.equal(readLoopHealthRecords(teamDir).at(-1)?.outcome, "merged");
  } finally {
    restore(saved);
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("closing a delivery records a revert and the human reason as a catch", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-revert-health-"));
  const store = openTeamStore({ team: "team-a", dataDir });
  const saved = { ...process.env };
  const originalFetch = globalThis.fetch;
  try {
    process.env.TRIO_DELIVERY_MODE = "github";
    process.env.GITHUB_TOKEN = "stand-in";
    const bin = join(dataDir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    process.env.PATH = bin + ":" + (process.env.PATH ?? "");
    const teamDir = dirname(store.file);
    store.upsertTask({ id: "task-close-1", title: "Add lookup", status: "qa-passed", issueUrl: "https://github.com/example/shop/issues/7", pullUrl: "https://github.com/example/shop/pull/12", qaVerdict: "pass", qaEvidence: "[]" });
    recordLoopHealthAttempt({ teamDir, attempt: 1, gateOk: true, output: "gate passed" });
    mkdirSync(join(teamDir, "deliveries"), { recursive: true });
    await handleChat({ team: "team-a", store, dataDir, targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }] }, "chief-of-staff", "Close delivery pull request 12 with reason: the saved status is missing");
    const latest = readLoopHealthRecords(teamDir).at(-1);
    assert.equal(latest?.outcome, "reverted", store.listMessages("chief-of-staff").map((message) => message.text).join("\n"));
    assert.equal(latest?.humanCatches.includes("the saved status is missing"), true, JSON.stringify(latest));
  } finally {
    globalThis.fetch = originalFetch;
    restore(saved);
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

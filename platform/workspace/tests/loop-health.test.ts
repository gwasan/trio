import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { loopHealthTeamDir, recordLoopHealthAttempt, recordLoopHealthOutcome, recordLoopHealthProof, summarizeLoopHealth } from "../src/loop-health.ts";

test("loop-health records are written for passing, failing, and aborted attempts and report trust stage", () => {
  const teamDir = mkdtempSync(join(tmpdir(), "trio-loop-health-"));
  try {
    const failed = recordLoopHealthAttempt({ teamDir, attempt: 1, gateOk: false, output: "gate failed", model: "zai.glm-5", modelReason: "initial" });
    const aborted = recordLoopHealthAttempt({ teamDir, attempt: 2, gateOk: false, aborted: true, output: "cost cap reached", model: "zai.glm-5", modelReason: "initial" });
    const passed = recordLoopHealthAttempt({ teamDir, attempt: 3, gateOk: true, output: "gate passed", model: "global.zai.glm-5.3", modelReason: "fallback" });
    recordLoopHealthProof(teamDir, true);
    recordLoopHealthOutcome(teamDir, "merged");
    for (const dir of [join(teamDir, "loop-health"), join(teamDir, "evidence", "loop-health")]) {
      const failRecord = JSON.parse(readFileSync(join(dir, "attempt-1.json"), "utf8")) as { attempt: number; gateResult: string; outcome: string; trajectoryPath: string; humanCatches: unknown[] };
      const abortRecord = JSON.parse(readFileSync(join(dir, "attempt-2.json"), "utf8")) as { gateResult: string; outcome: string };
      const passRecord = JSON.parse(readFileSync(join(dir, "attempt-3.json"), "utf8")) as { attempt: number; gateResult: string; proofResult: string; outcome: string; model: string; modelReason: string };
      assert.equal(failRecord.attempt, 1);
      assert.equal(failRecord.gateResult, "fail");
      assert.equal(failRecord.outcome, "failed");
      assert.equal(Array.isArray(failRecord.humanCatches), true);
      assert.equal(existsSync(failRecord.trajectoryPath), true);
      assert.equal(abortRecord.gateResult, "aborted");
      assert.equal(abortRecord.outcome, "aborted");
      assert.equal(passRecord.attempt, 3);
      assert.equal(passRecord.gateResult, "pass");
      assert.equal(passRecord.proofResult, "pass");
      assert.equal(passRecord.outcome, "merged");
      assert.equal(passRecord.model, "global.zai.glm-5.3");
      assert.equal(passRecord.modelReason, "fallback");
      const summary = readFileSync(join(dir, "summary.jsonl"), "utf8").trim().split("\n");
      assert.equal(summary.length >= 4, true, summary.join("\n"));
    }
    assert.equal(failed.gateResult, "fail");
    assert.equal(aborted.gateResult, "aborted");
    assert.equal(passed.gateResult, "pass");
    assert.equal(summarizeLoopHealth(teamDir).stage, "low-trust");

    const highDir = mkdtempSync(join(tmpdir(), "trio-loop-high-"));
    try {
      for (let i = 1; i <= 4; i += 1) {
        recordLoopHealthAttempt({ teamDir: highDir, attempt: i, gateOk: true, output: "ok" });
        recordLoopHealthProof(highDir, true);
        recordLoopHealthOutcome(highDir, "merged");
      }
      recordLoopHealthAttempt({ teamDir: highDir, attempt: 5, gateOk: false, output: "fail" });
      assert.equal(summarizeLoopHealth(highDir).stage, "high-trust");
    } finally {
      rmSync(highDir, { recursive: true, force: true });
    }

    const factoryDir = mkdtempSync(join(tmpdir(), "trio-loop-factory-"));
    try {
      for (let i = 1; i <= 10; i += 1) {
        recordLoopHealthAttempt({ teamDir: factoryDir, attempt: i, gateOk: true, output: "ok" });
        recordLoopHealthProof(factoryDir, true);
        recordLoopHealthOutcome(factoryDir, "merged");
      }
      assert.equal(summarizeLoopHealth(factoryDir).stage, "factory");
    } finally {
      rmSync(factoryDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(teamDir, { recursive: true, force: true });
  }
});

function usageControl(rows: readonly { input: number; output: number; cacheRead: number; cacheWrite: number }[]): string {
  const dir = mkdtempSync(join(tmpdir(), "trio-loop-usage-"));
  const database = join(dir, "usage.db");
  const db = new DatabaseSync(database);
  db.exec("create table part (data text)");
  for (const row of rows) {
    db.prepare("insert into part(data) values (?)").run(JSON.stringify({
      type: "step-finish",
      tokens: { input: row.input, output: row.output, reasoning: 0, cache: { read: row.cacheRead, write: row.cacheWrite } },
    }));
  }
  db.close();
  writeFileSync(join(dir, "budget.json"), JSON.stringify({
    attemptCapUsd: 4,
    totalCapUsd: 42,
    previousSpendUsd: 0,
    inputPerMillion: 1,
    outputPerMillion: 1,
    database,
    baselineRow: 0,
  }) + "\n");
  return dir;
}

test("each attempt records its own cache-read tokens", () => {
  const teamDir = mkdtempSync(join(tmpdir(), "trio-loop-cache-"));
  const control = usageControl([{ input: 10, output: 2, cacheRead: 7, cacheWrite: 1 }]);
  const previous = process.env.TRIO_COST_CONTROL_DIR;
  try {
    process.env.TRIO_COST_CONTROL_DIR = control;
    const first = recordLoopHealthAttempt({ teamDir, attempt: 1, gateOk: false, output: "fail" });
    assert.equal(first.tokens?.cacheRead, 7);
    const db = new DatabaseSync(join(control, "usage.db"));
    db.prepare("insert into part(data) values (?)").run(JSON.stringify({
      type: "step-finish",
      tokens: { input: 20, output: 3, reasoning: 0, cache: { read: 11, write: 0 } },
    }));
    db.close();
    const second = recordLoopHealthAttempt({ teamDir, attempt: 2, gateOk: true, output: "ok" });
    assert.equal(second.tokens?.cacheRead, 11);
    const stored = JSON.parse(readFileSync(join(teamDir, "loop-health", "attempt-2.json"), "utf8")) as { tokens: { cacheRead: number } | null };
    assert.equal(stored.tokens?.cacheRead, 11);
  } finally {
    if (previous === undefined) delete process.env.TRIO_COST_CONTROL_DIR;
    else process.env.TRIO_COST_CONTROL_DIR = previous;
    rmSync(teamDir, { recursive: true, force: true });
    rmSync(control, { recursive: true, force: true });
  }
});

test("the loop-health summary command reports the stage from team records", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-loop-cli-"));
  try {
    const dir = join(root, "data", "teams", "alpha", "loop-health");
    mkdirSync(dir, { recursive: true });
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      writeFileSync(join(dir, "attempt-" + String(attempt) + ".json"), JSON.stringify({
        trajectoryPath: "",
        attempt,
        costUsd: 0,
        tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 3, cacheWrite: 0 },
        gateResult: "pass",
        proofResult: "pass",
        humanCatches: [],
        outcome: "merged",
        recordedAt: "2027-01-01T00:00:00.000Z",
      }) + "\n");
    }
    const result = spawnSync(process.execPath, ["--experimental-strip-types", join(import.meta.dirname, "../../../packages/cli/src/cli.ts"), "loop-health", "--dir", root], { encoding: "utf8" });
    assert.equal(result.status, 0, String(result.stderr ?? "") + String(result.stdout ?? ""));
    const summary = JSON.parse(String(result.stdout ?? "")) as { stage: string; mergedChanges: number };
    assert.equal(summary.mergedChanges, 4);
    assert.equal(summary.stage, "factory");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loop-health recording skips a shallow checkout instead of writing outside a team data directory", () => {
  const previousTeam = process.env.TRIO_TEAM_DIR;
  const previousData = process.env.TRIO_DATA_DIR;
  delete process.env.TRIO_TEAM_DIR;
  delete process.env.TRIO_DATA_DIR;
  const notices: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    notices.push(args.map(String).join(" "));
  };
  try {
    const derived = loopHealthTeamDir(tmpdir());
    assert.equal(derived, undefined);
    assert.equal(notices.some((line) => line.includes("loop-health recording skipped")), true, notices.join("\n"));
    assert.equal(existsSync("/loop-health"), false);
    const outside = loopHealthTeamDir(tmpdir(), "/");
    assert.equal(outside, undefined);
    assert.equal(existsSync("/loop-health"), false);
    const teamDir = mkdtempSync(join(tmpdir(), "trio-loop-explicit-"));
    try {
      const explicit = loopHealthTeamDir(tmpdir(), teamDir);
      assert.equal(explicit, teamDir);
      recordLoopHealthAttempt({ teamDir: explicit ?? "", attempt: 1, gateOk: false, output: "fail" });
      assert.equal(existsSync(join(teamDir, "loop-health", "attempt-1.json")), true);
    } finally {
      rmSync(teamDir, { recursive: true, force: true });
    }
  } finally {
    console.error = originalError;
    if (previousTeam === undefined) delete process.env.TRIO_TEAM_DIR;
    else process.env.TRIO_TEAM_DIR = previousTeam;
    if (previousData === undefined) delete process.env.TRIO_DATA_DIR;
    else process.env.TRIO_DATA_DIR = previousData;
  }
});

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createOpencodeDriver } from "../src/opencode-driver.ts";

test("a cost cap before the first attempt writes an aborted loop-health record", async () => {
  const teamDir = mkdtempSync(join(tmpdir(), "trio-cap-health-"));
  const costDir = mkdtempSync(join(tmpdir(), "trio-cap-cost-"));
  const worktree = mkdtempSync(join(tmpdir(), "trio-cap-tree-"));
  const saved = { ...process.env };
  let runs = 0;
  try {
    writeFileSync(join(costDir, "budget.json"), JSON.stringify({
      attemptCapUsd: 4,
      totalCapUsd: 42,
      previousSpendUsd: 42,
      inputPerMillion: 1.68,
      outputPerMillion: 5.28,
      database: join(costDir, "usage.db"),
      baselineRow: 0,
    }) + "\n");
    process.env.TRIO_COST_CONTROL_DIR = costDir;
    process.env.TRIO_TEAM_DIR = teamDir;
    const driver = createOpencodeDriver(
      async () => {
        runs += 1;
        return { ok: true, output: "should not run", timedOut: false };
      },
      () => "/usr/bin/opencode",
    );
    const result = await driver.run({
      worktree,
      system: "Stay inside the worktree.",
      brief: "Build the page.",
      converse: async () => ({ text: "", toolCalls: [], stopReason: "" }),
      evaluateGates: async () => ({ ok: false, output: "gate not reached" }),
    });
    assert.equal(runs, 0);
    assert.equal(result.attempts, 0);
    assert.equal(result.ok, false);
    const recordPath = join(teamDir, "loop-health", "attempt-1.json");
    assert.equal(existsSync(recordPath), true);
    const record = JSON.parse(readFileSync(recordPath, "utf8")) as { outcome: string; gateResult: string; attempt: number };
    assert.equal(record.attempt, 1);
    assert.equal(record.outcome, "aborted");
    assert.equal(record.gateResult, "aborted");
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(teamDir, { recursive: true, force: true });
    rmSync(costDir, { recursive: true, force: true });
    rmSync(worktree, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { loopHealthStageFor } from "../../gate/src/check-automation.ts";
import { readLoopHealthRecords, recordLoopHealthAttempt, recordLoopHealthOutcome, recordLoopHealthProof, summarizeLoopHealth } from "../src/loop-health.ts";

function withDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "trio-loop-review-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function withEnv(values: Record<string, string | undefined>, run: () => void): void {
  const saved = Object.keys(values).map((key) => [key, process.env[key]] as const);
  const apply = (key: string, value: string | undefined): void => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  try {
    for (const [key, value] of Object.entries(values)) apply(key, value);
    run();
  } finally {
    for (const [key, value] of saved) apply(key, value);
  }
}

function addUsage(database: string, cacheReads: readonly number[]): void {
  const db = new DatabaseSync(database);
  db.exec("create table if not exists part (data text)");
  for (const read of cacheReads) {
    db.prepare("insert into part(data) values (?)").run(JSON.stringify({ type: "step-finish", tokens: { input: 1, output: 1, reasoning: 0, cache: { read, write: 0 } } }));
  }
  db.close();
}

function control(dir: string, name: string, cacheReads: readonly number[]): string {
  const target = join(dir, name);
  mkdirSync(target);
  const database = join(target, "usage.db");
  addUsage(database, cacheReads);
  writeFileSync(join(target, "budget.json"), JSON.stringify({ attemptCapUsd: 4, totalCapUsd: 42, previousSpendUsd: 0, inputPerMillion: 1, outputPerMillion: 1, database, baselineRow: 0 }));
  return target;
}

test("a later delivery that restarts at attempt 1 keeps the records and trajectories of earlier deliveries", () => {
  withDir((teamDir) => {
    for (const output of ["first", "second", "third"]) {
      recordLoopHealthAttempt({ teamDir, attempt: 1, gateOk: true, output });
      recordLoopHealthOutcome(teamDir, "merged");
    }
    const records = readLoopHealthRecords(teamDir);
    assert.deepEqual(records.map((record) => record.attempt), [1, 1, 1]);
    assert.equal(new Set(records.map((record) => record.trajectoryPath)).size, 3);
    assert.equal(records.every((record) => existsSync(record.trajectoryPath)), true);
    assert.equal(summarizeLoopHealth(teamDir).mergedChanges, 3);
  });
});

test("proof and merge results update the newest delivery, not the highest attempt number of an older one", () => {
  withDir((teamDir) => {
    recordLoopHealthAttempt({ teamDir, attempt: 1, gateOk: false, output: "" });
    recordLoopHealthAttempt({ teamDir, attempt: 2, gateOk: false, output: "" });
    recordLoopHealthAttempt({ teamDir, attempt: 1, gateOk: true, output: "" });
    recordLoopHealthProof(teamDir, true);
    recordLoopHealthOutcome(teamDir, "merged");
    assert.deepEqual(readLoopHealthRecords(teamDir).map((record) => [record.attempt, record.proofResult, record.outcome]), [
      [1, "not-run", "failed"],
      [2, "not-run", "failed"],
      [1, "pass", "merged"],
    ]);
  });
});

test("the merge rate counts changes, so four merged changes at 1.5 attempts each are high trust", () => {
  withDir((teamDir) => {
    for (const attempts of [2, 1, 2, 1]) {
      for (let attempt = 1; attempt <= attempts; attempt += 1) recordLoopHealthAttempt({ teamDir, attempt, gateOk: attempt === attempts, output: "" });
      recordLoopHealthOutcome(teamDir, "merged");
    }
    const summary = summarizeLoopHealth(teamDir);
    assert.equal(summary.totalChanges, 4);
    assert.equal(summary.mergeRate, 1);
    assert.equal(summary.attemptsPerAccepted, 1.5);
    assert.equal(summary.stage, "high-trust");
  });
});

test("an abandoned delivery counts as an unmerged change", () => {
  withDir((teamDir) => {
    recordLoopHealthAttempt({ teamDir, attempt: 1, gateOk: false, output: "" });
    recordLoopHealthAttempt({ teamDir, attempt: 2, gateOk: false, aborted: true, output: "" });
    recordLoopHealthAttempt({ teamDir, attempt: 1, gateOk: true, output: "" });
    recordLoopHealthOutcome(teamDir, "merged");
    const summary = summarizeLoopHealth(teamDir);
    assert.equal(summary.totalChanges, 2);
    assert.equal(summary.mergeRate, 0.5);
  });
});

test("cache-read tokens restart from the baseline when the usage database changes", () => {
  withDir((dir) => {
    const teamDir = join(dir, "team");
    withEnv({ TRIO_COST_CONTROL_DIR: control(dir, "one", [1, 2, 3]) }, () => {
      assert.equal(recordLoopHealthAttempt({ teamDir, attempt: 1, gateOk: true, output: "" }).tokens?.cacheRead, 6);
    });
    withEnv({ TRIO_COST_CONTROL_DIR: control(dir, "two", [50]) }, () => {
      assert.equal(recordLoopHealthAttempt({ teamDir, attempt: 1, gateOk: true, output: "" }).tokens?.cacheRead, 50);
    });
  });
});

test("without a budget, earlier usage in the builder database is not charged to the first attempt", () => {
  withDir((home) => {
    mkdirSync(join(home, ".local/share/opencode"), { recursive: true });
    const database = join(home, ".local/share/opencode/opencode.db");
    addUsage(database, [900]);
    const teamDir = join(home, "team");
    withEnv({ HOME: home, TRIO_COST_CONTROL_DIR: undefined }, () => {
      assert.equal(recordLoopHealthAttempt({ teamDir, attempt: 1, gateOk: false, output: "" }).tokens, null);
      addUsage(database, [11]);
      assert.equal(recordLoopHealthAttempt({ teamDir, attempt: 2, gateOk: true, output: "" }).tokens?.cacheRead, 11);
    });
  });
});

test("the summary and the automation gate report the same stage, that of the least trusted team", () => {
  for (const data of ["data", ".trio-data"]) {
    withDir((root) => {
      const good = join(root, data, "teams", "good");
      const bad = join(root, data, "teams", "bad");
      for (let change = 0; change < 9; change += 1) {
        recordLoopHealthAttempt({ teamDir: good, attempt: 1, gateOk: true, output: "" });
        recordLoopHealthOutcome(good, "merged");
      }
      assert.equal(summarizeLoopHealth(root).stage, "factory");
      assert.equal(loopHealthStageFor(root), "factory");
      recordLoopHealthAttempt({ teamDir: bad, attempt: 1, gateOk: false, output: "" });
      assert.equal(summarizeLoopHealth(root).stage, "low-trust");
      assert.equal(loopHealthStageFor(root), "low-trust");
      assert.equal(summarizeLoopHealth(root).mergedChanges, 9);
    });
  }
});

test("the evidence copy keeps every delivery too", () => {
  withDir((teamDir) => {
    recordLoopHealthAttempt({ teamDir, attempt: 1, gateOk: false, output: "" });
    recordLoopHealthAttempt({ teamDir, attempt: 1, gateOk: true, output: "" });
    const evidence = join(teamDir, "evidence", "loop-health");
    assert.match(readFileSync(join(evidence, "attempt-1.json"), "utf8"), /"gateResult": "fail"/);
    assert.match(readFileSync(join(evidence, "attempt-2.json"), "utf8"), /"gateResult": "pass"/);
  });
});

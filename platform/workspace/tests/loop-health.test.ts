import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { recordLoopHealthAttempt, recordLoopHealthProof } from "../src/loop-health.ts";

test("loop-health records are written for a passing attempt and a failing attempt", () => {
  const teamDir = mkdtempSync(join(tmpdir(), "trio-loop-health-"));
  try {
    const failed = recordLoopHealthAttempt({ teamDir, attempt: 1, gateOk: false, output: "gate failed" });
    const passed = recordLoopHealthAttempt({ teamDir, attempt: 2, gateOk: true, output: "gate passed" });
    recordLoopHealthProof(teamDir, true);
    for (const dir of [join(teamDir, "loop-health"), join(teamDir, "evidence", "loop-health")]) {
      const failRecord = JSON.parse(readFileSync(join(dir, "attempt-1.json"), "utf8")) as { attempt: number; gateResult: string; trajectoryPath: string; humanCatches: unknown[] };
      const passRecord = JSON.parse(readFileSync(join(dir, "attempt-2.json"), "utf8")) as { attempt: number; gateResult: string; proofResult: string; trajectoryPath: string };
      assert.equal(failRecord.attempt, 1);
      assert.equal(failRecord.gateResult, "fail");
      assert.equal(Array.isArray(failRecord.humanCatches), true);
      assert.equal(existsSync(failRecord.trajectoryPath), true);
      assert.equal(passRecord.attempt, 2);
      assert.equal(passRecord.gateResult, "pass");
      assert.equal(passRecord.proofResult, "pass");
      const summary = readFileSync(join(dir, "summary.jsonl"), "utf8").trim().split("\n");
      assert.equal(summary.length >= 3, true, summary.join("\n"));
    }
    assert.equal(failed.gateResult, "fail");
    assert.equal(passed.gateResult, "pass");
  } finally {
    rmSync(teamDir, { recursive: true, force: true });
  }
});

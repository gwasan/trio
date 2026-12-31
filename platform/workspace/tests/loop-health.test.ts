import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { recordLoopHealthAttempt, recordLoopHealthOutcome, recordLoopHealthProof, summarizeLoopHealth } from "../src/loop-health.ts";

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

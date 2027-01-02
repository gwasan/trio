import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import { automationGateProblems } from "../src/automation-gate.ts";

test("high-trust and factory automation features are refused at low trust", () => {
  const problems = automationGateProblems({
    multipleCandidates: true,
    playwrightHealer: true,
    criticModel: true,
    triggers: true,
    scheduledRuns: true,
    mergeQueueAutomation: true,
    autoMerge: true,
  }, "low-trust");
  assert.equal(problems.length, 7, problems.join("\n"));
  assert.equal(problems.some((p) => p.includes("playwrightHealer requires high-trust")), true);
  assert.equal(problems.some((p) => p.includes("autoMerge requires factory")), true);
});

test("high-trust features pass at high-trust while factory features still fail", () => {
  assert.deepEqual(automationGateProblems({ multipleCandidates: true, playwrightHealer: true, criticModel: true }, "high-trust"), []);
  const factoryProblems = automationGateProblems({ triggers: true, autoMerge: true }, "high-trust");
  assert.equal(factoryProblems.length, 2);
});

test("all automation features pass at factory stage or with a dated decision record override", () => {
  const all = { multipleCandidates: true, playwrightHealer: true, criticModel: true, triggers: true, scheduledRuns: true, mergeQueueAutomation: true, autoMerge: true };
  assert.deepEqual(automationGateProblems(all, "factory"), []);
  const repoRoot = join(import.meta.dirname, "../../..");
  assert.deepEqual(automationGateProblems({ ...all, overrideDecisionRecord: "docs/decisions/0006-loop-health-thresholds.md" }, "low-trust", repoRoot), []);
});

test("a reviewer model is refused at low trust and allowed at high trust", () => {
  const problems = automationGateProblems({ reviewerModel: true }, "low-trust");
  assert.equal(problems.some((problem) => problem.includes("reviewerModel requires high-trust")), true, problems.join("\n"));
  assert.deepEqual(automationGateProblems({ reviewerModel: true }, "high-trust"), []);
});

test("a feature switched on with a value other than true is still refused at low trust", () => {
  const config = { autoMerge: "yes", triggers: ["push"], scheduledRuns: { cron: "0 0 * * *" }, criticModel: "example-model", candidates: "3", reviewerModel: false } as unknown as Parameters<typeof automationGateProblems>[0];
  const problems = automationGateProblems(config, "low-trust").join("\n");
  for (const feature of ["autoMerge", "triggers", "scheduledRuns", "criticModel", "multipleCandidates"]) assert.match(problems, new RegExp("feature " + feature + " requires"));
  assert.doesNotMatch(problems, /reviewerModel/);
});

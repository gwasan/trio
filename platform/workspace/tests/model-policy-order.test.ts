import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { estimateAttemptCostUsd, paidAttemptLaunch, paidAttemptLaunchFromEnvironment, selectBuilderModel } from "../src/model-policy.ts";
import { opencodeModel } from "../src/opencode-driver.ts";

const typicalUsage = { steps: 20, input: 1_000_000, output: 100_000, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
const heavyUsage = { steps: 40, input: 2_200_000, output: 150_000, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
const hugeUsage = { steps: 80, input: 4_000_000, output: 400_000, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
const atFourUsage = { steps: 1, input: 2_000_000, output: 130_000, reasoning: 0, cacheRead: 0, cacheWrite: 0 };

function control(tokens: { input: number; output: number }, extra: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "trio-model-order-"));
  const database = join(dir, "usage.db");
  const db = new DatabaseSync(database);
  db.exec("create table part (data text)");
  db.prepare("insert into part(data) values (?)").run(JSON.stringify({ type: "step-finish", tokens }));
  db.close();
  writeFileSync(join(dir, "budget.json"), JSON.stringify({
    attemptCapUsd: 4,
    totalCapUsd: 42,
    previousSpendUsd: 0,
    inputPerMillion: 1.68,
    outputPerMillion: 5.28,
    database,
    baselineRow: 0,
    ...extra,
  }) + "\n");
  return dir;
}

test("the first paid attempt selects GLM 5.3 when the recorded-token estimate is under $4", () => {
  const estimated = estimateAttemptCostUsd(typicalUsage, "global.zai.glm-5.3");
  assert.equal(estimated < 4, true, String(estimated));
  const selected = selectBuilderModel({ recordedUsage: typicalUsage, remainingTotalBudgetUsd: 42 });
  assert.equal(selected.allowed, true);
  if (selected.allowed) {
    assert.equal(selected.model, "global.zai.glm-5.3");
    assert.equal(selected.attemptCapUsd, 4);
    assert.match(selected.reason, /GLM 5\.3/);
    assert.equal(selected.model.includes("glm-5") && !selected.model.includes("glm-5.3"), false);
  }
});

test("when GLM 5.3 is not under $4, Kimi K3 is selected if the estimate is $10 or less and inside the remaining total", () => {
  const glm = estimateAttemptCostUsd(heavyUsage, "global.zai.glm-5.3");
  const kimi = estimateAttemptCostUsd(heavyUsage, "global.moonshotai.kimi-k3");
  assert.equal(glm >= 4, true, String(glm));
  assert.equal(kimi <= 10, true, String(kimi));
  const selected = selectBuilderModel({ recordedUsage: heavyUsage, remainingTotalBudgetUsd: 42 });
  assert.equal(selected.allowed, true);
  if (selected.allowed) {
    assert.equal(selected.model, "global.moonshotai.kimi-k3");
    assert.equal(selected.attemptCapUsd, 10);
    assert.match(selected.reason, /Kimi K3/);
  }
});

test("an estimate of $4 or more skips GLM 5.3", () => {
  const estimated = estimateAttemptCostUsd(atFourUsage, "global.zai.glm-5.3");
  assert.equal(estimated >= 4, true, String(estimated));
  const selected = selectBuilderModel({ recordedUsage: atFourUsage, remainingTotalBudgetUsd: 42 });
  assert.equal(selected.allowed, true);
  if (selected.allowed) assert.equal(selected.model, "global.moonshotai.kimi-k3");
});

test("launch is refused when neither candidate stays inside its cap and the $42 total", () => {
  const selected = selectBuilderModel({ recordedUsage: hugeUsage, remainingTotalBudgetUsd: 42 });
  assert.equal(selected.allowed, false);
  assert.match(selected.reason, /exceeds cap|cost cap|remaining budget/);
  const overTotal = selectBuilderModel({ recordedUsage: typicalUsage, remainingTotalBudgetUsd: 1 });
  assert.equal(overTotal.allowed, false);
});

test("two failures on the same premise stop spending before another model is chosen", () => {
  const stopped = selectBuilderModel({
    recordedUsage: typicalUsage,
    remainingTotalBudgetUsd: 42,
    samePremiseFailures: 2,
  });
  assert.equal(stopped.allowed, false);
  assert.match(stopped.reason, /same premise/);
});

test("after a GLM 5.3 model failure, Kimi K3 is the fallback and GLM 5 is never selected", () => {
  const fallback = selectBuilderModel({
    previousModel: "global.zai.glm-5.3",
    failureKind: "model",
    recordedUsage: typicalUsage,
    remainingTotalBudgetUsd: 42,
  });
  assert.equal(fallback.allowed, true);
  if (fallback.allowed) {
    assert.equal(fallback.model, "global.moonshotai.kimi-k3");
    assert.equal(fallback.model.includes("glm-5") && !fallback.model.includes("kimi"), false);
  }
  const dropped = selectBuilderModel({
    previousModel: "zai.glm-5",
    failureKind: "model",
    recordedUsage: typicalUsage,
    remainingTotalBudgetUsd: 42,
  });
  assert.equal(dropped.allowed, true);
  if (dropped.allowed) assert.equal(dropped.model, "global.zai.glm-5.3");
});

test("paid launch estimates from recorded tokens, refuses over the cap, and does not keep a dropped GLM 5 id", () => {
  const small = control({ input: 200_000, output: 20_000 });
  const huge = control({ input: 4_000_000, output: 400_000 });
  const saved = { ...process.env };
  try {
    process.env.TRIO_COST_CONTROL_DIR = small;
    process.env.TRIO_MODEL = "zai.glm-5";
    delete process.env.TRIO_PREVIOUS_MODEL;
    delete process.env.TRIO_SAME_PREMISE_FAILURES;
    const allowed = paidAttemptLaunchFromEnvironment();
    assert.equal(allowed?.allowed, true, JSON.stringify(allowed));
    if (allowed?.allowed) {
      assert.equal(allowed.model, "global.zai.glm-5.3");
      assert.match(allowed.reason, /GLM 5\.3/);
    }

    process.env.TRIO_COST_CONTROL_DIR = huge;
    const refused = paidAttemptLaunchFromEnvironment();
    assert.equal(refused?.allowed, false, JSON.stringify(refused));
    assert.match(refused?.reason ?? "", /exceeds cap|cost cap|remaining budget/);

    process.env.TRIO_COST_CONTROL_DIR = small;
    process.env.TRIO_PREVIOUS_MODEL = "global.zai.glm-5.3";
    process.env.TRIO_PREVIOUS_FAILURE_KIND = "model";
    const fallback = paidAttemptLaunchFromEnvironment();
    assert.equal(fallback?.allowed, true, JSON.stringify(fallback));
    if (fallback?.allowed) assert.equal(fallback.model, "global.moonshotai.kimi-k3");

    process.env.TRIO_SAME_PREMISE_FAILURES = "2";
    const stopped = paidAttemptLaunchFromEnvironment();
    assert.equal(stopped?.allowed, false, JSON.stringify(stopped));
    assert.match(stopped?.reason ?? "", /same premise/);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(small, { recursive: true, force: true });
    rmSync(huge, { recursive: true, force: true });
  }
});

test("paidAttemptLaunch refuses a candidate whose estimate would pass the remaining $42 total", () => {
  const launch = paidAttemptLaunch({
    budget: {
      attemptCapUsd: 4,
      totalCapUsd: 42,
      previousSpendUsd: 41.5,
      inputPerMillion: 1.68,
      outputPerMillion: 5.28,
      database: "unused",
    },
    recordedUsage: typicalUsage,
  });
  assert.equal(launch.allowed, false);
});

test("OpenCode model resolution uses the policy-selected id when a paid launch is allowed", () => {
  const small = control({ input: 200_000, output: 20_000 });
  const saved = { ...process.env };
  try {
    process.env.TRIO_COST_CONTROL_DIR = small;
    process.env.TRIO_MODEL = "zai.glm-5";
    delete process.env.TRIO_OPENCODE_MODEL;
    delete process.env.TRIO_PREVIOUS_MODEL;
    delete process.env.TRIO_PROVIDER;
    assert.equal(opencodeModel(process.env), "amazon-bedrock/global.zai.glm-5.3");
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(small, { recursive: true, force: true });
  }
});

test("TRIO_OPENCODE_MODEL cannot replace the policy-selected model with a different id", () => {
  const small = control({ input: 200_000, output: 20_000 });
  const saved = { ...process.env };
  try {
    process.env.TRIO_COST_CONTROL_DIR = small;
    process.env.TRIO_MODEL = "global.zai.glm-5.3";
    process.env.TRIO_OPENCODE_MODEL = "global.moonshotai.kimi-k3";
    delete process.env.TRIO_PREVIOUS_MODEL;
    delete process.env.TRIO_PROVIDER;
    assert.throws(() => opencodeModel(process.env), /Fix: TRIO_OPENCODE_MODEL must be the policy-selected model global\.zai\.glm-5\.3/);
    process.env.TRIO_OPENCODE_MODEL = "amazon-bedrock/global.zai.glm-5.3";
    assert.equal(opencodeModel(process.env), "amazon-bedrock/global.zai.glm-5.3");
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(small, { recursive: true, force: true });
  }
});

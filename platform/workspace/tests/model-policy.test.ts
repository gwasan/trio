import assert from "node:assert/strict";
import { test } from "node:test";

import { estimateAttemptCostUsd, selectBuilderModel } from "../src/model-policy.ts";

const typicalUsage = { steps: 20, input: 1_000_000, output: 100_000, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
const heavyUsage = { steps: 40, input: 2_200_000, output: 150_000, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
const hugeUsage = { steps: 80, input: 4_000_000, output: 400_000, reasoning: 0, cacheRead: 0, cacheWrite: 0 };

test("cost is estimated from recorded tokens and launch is refused over cap", () => {
  const cost = estimateAttemptCostUsd(typicalUsage, "global.zai.glm-5.3");
  assert.equal(Math.abs(cost - 2.208) < 0.001, true, String(cost));
  const refused = selectBuilderModel({ recordedUsage: hugeUsage, remainingTotalBudgetUsd: 20 });
  assert.equal(refused.allowed, false);
  assert.match(refused.reason, /exceeds cap/);
});

test("after a GLM 5 model failure, selects GLM 5.3 under $4 or falls back to Kimi K3 under $10", () => {
  const first = selectBuilderModel({ previousModel: "zai.glm-5", failureKind: "model", recordedUsage: typicalUsage, remainingTotalBudgetUsd: 20 });
  assert.equal(first.allowed, true);
  if (first.allowed) assert.equal(first.model, "global.zai.glm-5.3");

  const second = selectBuilderModel({ previousModel: "zai.glm-5", failureKind: "model", recordedUsage: heavyUsage, remainingTotalBudgetUsd: 20 });
  assert.equal(second.allowed, true);
  if (second.allowed) assert.equal(second.model, "global.moonshotai.kimi-k3");

  const stopped = selectBuilderModel({ previousModel: "zai.glm-5", failureKind: "model", recordedUsage: typicalUsage, remainingTotalBudgetUsd: 20, samePremiseFailures: 2 });
  assert.equal(stopped.allowed, false);
  assert.match(stopped.reason, /same premise/);
});

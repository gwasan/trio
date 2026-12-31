import type { ModelUsage } from "../../model-provider/src/cost-budget.ts";

export type ModelRate = {
  readonly id: string;
  readonly inputPerMillion: number;
  readonly outputPerMillion: number;
  readonly cachedInputPerMillion?: number;
  readonly defaultCapUsd: number;
};

export const MODEL_RATES: Readonly<Record<string, ModelRate>> = {
  "zai.glm-5": { id: "zai.glm-5", inputPerMillion: 1.03, outputPerMillion: 3.3, defaultCapUsd: 4 },
  "zai.glm-5.3": { id: "zai.glm-5.3", inputPerMillion: 1.68, outputPerMillion: 5.28, cachedInputPerMillion: 0.312, defaultCapUsd: 4 },
  "global.zai.glm-5.3": { id: "global.zai.glm-5.3", inputPerMillion: 1.68, outputPerMillion: 5.28, cachedInputPerMillion: 0.312, defaultCapUsd: 4 },
  "moonshotai.kimi-k3": { id: "moonshotai.kimi-k3", inputPerMillion: 3.0, outputPerMillion: 15.0, defaultCapUsd: 10 },
  "global.moonshotai.kimi-k3": { id: "global.moonshotai.kimi-k3", inputPerMillion: 3.0, outputPerMillion: 15.0, defaultCapUsd: 10 },
};

export function estimateAttemptCostUsd(usage: ModelUsage, modelId: string): number {
  const rate = MODEL_RATES[modelId];
  if (rate === undefined) throw new Error("Fix: unknown model rate for " + modelId);
  const inputCost =
    rate.cachedInputPerMillion !== undefined && usage.cacheRead > 0
      ? usage.input * rate.inputPerMillion + usage.cacheRead * rate.cachedInputPerMillion + usage.cacheWrite * rate.inputPerMillion
      : (usage.input + usage.cacheRead + usage.cacheWrite) * rate.inputPerMillion;
  return (inputCost + (usage.output + usage.reasoning) * rate.outputPerMillion) / 1_000_000;
}

export type ModelSelectionResult =
  | { readonly allowed: true; readonly model: string; readonly attemptCapUsd: number; readonly estimatedCostUsd: number; readonly reason: string }
  | { readonly allowed: false; readonly reason: string; readonly estimatedCostUsd?: number };

export function selectBuilderModel(input: {
  readonly previousModel?: string;
  readonly failureKind?: "model" | "plumbing";
  readonly recordedUsage: ModelUsage;
  readonly remainingTotalBudgetUsd: number;
  readonly samePremiseFailures?: number;
  readonly overlappingPaidAttempt?: boolean;
}): ModelSelectionResult {
  if (input.overlappingPaidAttempt === true) {
    return { allowed: false, reason: "Fix: an overlapping paid attempt is already running." };
  }
  if ((input.samePremiseFailures ?? 0) >= 2) {
    return { allowed: false, reason: "Fix: two failures share the same premise. Stop spending and test the premise first." };
  }
  if (input.previousModel === undefined || input.failureKind === "plumbing") {
    const model = "zai.glm-5";
    const estimatedCostUsd = estimateAttemptCostUsd(input.recordedUsage, model);
    const cap = Math.min(4, input.remainingTotalBudgetUsd);
    if (estimatedCostUsd > cap) {
      return {
        allowed: false,
        estimatedCostUsd,
        reason: "Fix: estimated cost $" + estimatedCostUsd.toFixed(2) + " for " + model + " exceeds cap $" + cap.toFixed(2) + ".",
      };
    }
    return { allowed: true, model, attemptCapUsd: cap, estimatedCostUsd, reason: "initial GLM 5 attempt within $4 cap" };
  }
  if (input.previousModel === "zai.glm-5" && input.failureKind === "model") {
    const glm53 = "global.zai.glm-5.3";
    const glm53Est = estimateAttemptCostUsd(input.recordedUsage, glm53);
    if (glm53Est <= 4 && glm53Est <= input.remainingTotalBudgetUsd) {
      return {
        allowed: true,
        model: glm53,
        attemptCapUsd: Math.min(4, input.remainingTotalBudgetUsd),
        estimatedCostUsd: glm53Est,
        reason: "fallback to GLM 5.3 after GLM 5 model failure (estimated $" + glm53Est.toFixed(2) + " <= $4)",
      };
    }
    const kimi = "global.moonshotai.kimi-k3";
    const kimiEst = estimateAttemptCostUsd(input.recordedUsage, kimi);
    if (kimiEst <= 10 && kimiEst <= input.remainingTotalBudgetUsd) {
      return {
        allowed: true,
        model: kimi,
        attemptCapUsd: Math.min(10, input.remainingTotalBudgetUsd),
        estimatedCostUsd: kimiEst,
        reason: "fallback to Kimi K3 after GLM 5 model failure (GLM 5.3 estimated $" + glm53Est.toFixed(2) + " > $4; Kimi K3 estimated $" + kimiEst.toFixed(2) + " <= $10)",
      };
    }
    return {
      allowed: false,
      estimatedCostUsd: kimiEst,
      reason: "Fix: fallback models exceed the cost cap (GLM 5.3 $" + glm53Est.toFixed(2) + ", Kimi K3 $" + kimiEst.toFixed(2) + ", remaining budget $" + input.remainingTotalBudgetUsd.toFixed(2) + ").",
    };
  }
  return { allowed: false, reason: "Fix: no further model fallback is permitted after " + input.previousModel + "." };
}

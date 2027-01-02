import {
  budgetKey,
  budgetReached,
  costControlDir,
  modelUsageCost,
  readAttemptSelection,
  readModelUsage,
  writeAttemptSelection,
  type ModelBudget,
  type ModelUsage,
} from "../../model-provider/src/cost-budget.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type ModelRate = {
  readonly id: string;
  readonly inputPerMillion: number;
  readonly outputPerMillion: number;
  readonly cachedInputPerMillion?: number;
  readonly defaultCapUsd: number;
};

export const GLM_53_MODEL = "global.zai.glm-5.3";
export const KIMI_K3_MODEL = "global.moonshotai.kimi-k3";
export const GLM_53_ATTEMPT_CAP_USD = 4;
export const KIMI_K3_ATTEMPT_CAP_USD = 10;
export const TOTAL_BUILDER_BUDGET_USD = 42;

export const MODEL_RATES: Readonly<Record<string, ModelRate>> = {
  "zai.glm-5": { id: "zai.glm-5", inputPerMillion: 1.03, outputPerMillion: 3.3, defaultCapUsd: 4 },
  "zai.glm-5.3": { id: "zai.glm-5.3", inputPerMillion: 1.68, outputPerMillion: 5.28, cachedInputPerMillion: 0.312, defaultCapUsd: 4 },
  "global.zai.glm-5.3": { id: "global.zai.glm-5.3", inputPerMillion: 1.68, outputPerMillion: 5.28, cachedInputPerMillion: 0.312, defaultCapUsd: 4 },
  "moonshotai.kimi-k3": { id: "moonshotai.kimi-k3", inputPerMillion: 3.0, outputPerMillion: 15.0, defaultCapUsd: 10 },
  "global.moonshotai.kimi-k3": { id: "global.moonshotai.kimi-k3", inputPerMillion: 3.0, outputPerMillion: 15.0, cachedInputPerMillion: 0.3, defaultCapUsd: 10 },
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

function isGlm53(model: string): boolean {
  return model === "zai.glm-5.3" || model === GLM_53_MODEL || model.endsWith("/zai.glm-5.3") || model.endsWith("/global.zai.glm-5.3");
}

function isKimiK3(model: string): boolean {
  return model === "moonshotai.kimi-k3" || model === KIMI_K3_MODEL || model.endsWith("/moonshotai.kimi-k3") || model.endsWith("/global.moonshotai.kimi-k3");
}

function isDroppedGlm5(model: string): boolean {
  return model === "zai.glm-5" || model.endsWith("/zai.glm-5");
}

function allowModel(model: string, attemptCapUsd: number, estimatedCostUsd: number, reason: string): ModelSelectionResult {
  return { allowed: true, model, attemptCapUsd, estimatedCostUsd, reason };
}

function refuseCost(glmEst: number, kimiEst: number, remainingTotalBudgetUsd: number): ModelSelectionResult {
  return {
    allowed: false,
    estimatedCostUsd: kimiEst,
    reason:
      "Fix: estimated cost exceeds cap (GLM 5.3 $" +
      glmEst.toFixed(2) +
      " under $" +
      GLM_53_ATTEMPT_CAP_USD.toFixed(2) +
      ", Kimi K3 $" +
      kimiEst.toFixed(2) +
      " at most $" +
      KIMI_K3_ATTEMPT_CAP_USD.toFixed(2) +
      ", remaining budget $" +
      remainingTotalBudgetUsd.toFixed(2) +
      ").",
  };
}

function selectPrimary(recordedUsage: ModelUsage, remainingTotalBudgetUsd: number): ModelSelectionResult {
  const glmEst = estimateAttemptCostUsd(recordedUsage, GLM_53_MODEL);
  if (glmEst < GLM_53_ATTEMPT_CAP_USD && glmEst <= remainingTotalBudgetUsd) {
    return allowModel(
      GLM_53_MODEL,
      Math.min(GLM_53_ATTEMPT_CAP_USD, remainingTotalBudgetUsd),
      glmEst,
      "GLM 5.3 first because the recorded-token estimate $" + glmEst.toFixed(2) + " is under $4",
    );
  }
  const kimiEst = estimateAttemptCostUsd(recordedUsage, KIMI_K3_MODEL);
  if (kimiEst <= KIMI_K3_ATTEMPT_CAP_USD && kimiEst <= remainingTotalBudgetUsd) {
    return allowModel(
      KIMI_K3_MODEL,
      Math.min(KIMI_K3_ATTEMPT_CAP_USD, remainingTotalBudgetUsd),
      kimiEst,
      "Kimi K3 fallback because GLM 5.3 estimated $" + glmEst.toFixed(2) + " is not under $4 and Kimi K3 estimated $" + kimiEst.toFixed(2) + " is $10 or less",
    );
  }
  return refuseCost(glmEst, kimiEst, remainingTotalBudgetUsd);
}

function selectKimi(recordedUsage: ModelUsage, remainingTotalBudgetUsd: number, why: string): ModelSelectionResult {
  const kimiEst = estimateAttemptCostUsd(recordedUsage, KIMI_K3_MODEL);
  if (kimiEst <= KIMI_K3_ATTEMPT_CAP_USD && kimiEst <= remainingTotalBudgetUsd) {
    return allowModel(
      KIMI_K3_MODEL,
      Math.min(KIMI_K3_ATTEMPT_CAP_USD, remainingTotalBudgetUsd),
      kimiEst,
      why + " Kimi K3 estimated $" + kimiEst.toFixed(2) + " is $10 or less",
    );
  }
  const glmEst = estimateAttemptCostUsd(recordedUsage, GLM_53_MODEL);
  return refuseCost(glmEst, kimiEst, remainingTotalBudgetUsd);
}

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
  const previous = input.previousModel;
  if (previous === undefined || input.failureKind === "plumbing" || isDroppedGlm5(previous)) {
    if (previous !== undefined && input.failureKind === "plumbing" && isKimiK3(previous)) {
      return selectKimi(input.recordedUsage, input.remainingTotalBudgetUsd, "retry Kimi K3 after a plumbing failure.");
    }
    return selectPrimary(input.recordedUsage, input.remainingTotalBudgetUsd);
  }
  if (isGlm53(previous) && input.failureKind === "model") {
    return selectKimi(input.recordedUsage, input.remainingTotalBudgetUsd, "fallback to Kimi K3 after a GLM 5.3 model failure.");
  }
  return { allowed: false, reason: "Fix: no further model fallback is permitted after " + previous + "." };
}

export type PaidAttemptLaunch =
  | { readonly allowed: true; readonly model: string; readonly reason: string; readonly estimatedCostUsd: number; readonly attemptCapUsd: number }
  | { readonly allowed: false; readonly reason: string };

export function paidAttemptLaunch(input: {
  readonly budget: ModelBudget;
  readonly recordedUsage: ModelUsage;
  readonly previous?: { readonly model?: string; readonly outcome?: string; readonly failureKind?: "model" | "plumbing" };
  readonly configuredModel?: string;
  readonly samePremiseFailures?: number;
  readonly overlappingPaidAttempt?: boolean;
}): PaidAttemptLaunch {
  const spent = modelUsageCost(input.recordedUsage, input.budget);
  const remainingTotalBudgetUsd = Math.min(TOTAL_BUILDER_BUDGET_USD, input.budget.totalCapUsd) - input.budget.previousSpendUsd - spent;
  const previousFailed = input.previous !== undefined && (input.previous.outcome === "failed" || input.previous.outcome === "aborted");
  const selection = selectBuilderModel({
    recordedUsage: input.recordedUsage,
    remainingTotalBudgetUsd,
    ...(previousFailed && input.previous?.model !== undefined ? { previousModel: input.previous.model } : {}),
    ...(previousFailed ? { failureKind: input.previous?.failureKind ?? "plumbing" } : {}),
    ...(input.samePremiseFailures === undefined ? {} : { samePremiseFailures: input.samePremiseFailures }),
    ...(input.overlappingPaidAttempt === undefined ? {} : { overlappingPaidAttempt: input.overlappingPaidAttempt }),
  });
  if (!selection.allowed) return { allowed: false, reason: selection.reason };
  const model = selection.model;
  const estimatedCostUsd = estimateAttemptCostUsd(input.recordedUsage, model);
  const attemptCapUsd = Math.min(selection.attemptCapUsd, remainingTotalBudgetUsd);
  const overGlm = model === GLM_53_MODEL && estimatedCostUsd >= GLM_53_ATTEMPT_CAP_USD;
  const overKimi = model === KIMI_K3_MODEL && estimatedCostUsd > KIMI_K3_ATTEMPT_CAP_USD;
  if (overGlm || overKimi || estimatedCostUsd > attemptCapUsd) {
    return { allowed: false, reason: "Fix: estimated cost $" + estimatedCostUsd.toFixed(2) + " for " + model + " exceeds cap $" + attemptCapUsd.toFixed(2) + "." };
  }
  return { allowed: true, model, reason: selection.reason, estimatedCostUsd, attemptCapUsd };
}

export function paidAttemptLaunchFromEnvironment(env: NodeJS.ProcessEnv = process.env): PaidAttemptLaunch | undefined {
  const dir = costControlDir(env);
  if (dir === undefined) return undefined;
  const file = join(dir, "budget.json");
  if (!existsSync(file)) return undefined;
  let budget: ModelBudget;
  try {
    budget = JSON.parse(readFileSync(file, "utf8")) as ModelBudget;
  } catch {
    return { allowed: false, reason: "Fix: the cost budget file could not be read before launch." };
  }
  let recordedUsage: ModelUsage;
  try {
    recordedUsage = readModelUsage(budget.database, budget.baselineRow ?? 0);
  } catch {
    recordedUsage = { steps: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  }
  const previousModel = (env.TRIO_PREVIOUS_MODEL ?? "").trim();
  const failureKind = (env.TRIO_PREVIOUS_FAILURE_KIND ?? "").trim();
  const samePremise = Number(env.TRIO_SAME_PREMISE_FAILURES ?? "0");
  const overlappingPaidAttempt = existsSync(join(dir, "paid-attempt.lock"));
  const previousKey = previousModel + "|" + failureKind;
  const active = readAttemptSelection(dir, budget);
  const resumable = !overlappingPaidAttempt && !(samePremise >= 2) && active !== undefined && active.previousKey === previousKey;
  if (resumable && !budgetReached(recordedUsage, budget, active)) {
    return {
      allowed: true,
      model: active.model,
      reason: active.reason,
      estimatedCostUsd: estimateAttemptCostUsd(recordedUsage, active.model),
      attemptCapUsd: active.attemptCapUsd,
    };
  }
  const launch = paidAttemptLaunch({
    budget,
    recordedUsage,
    configuredModel: (env.TRIO_MODEL ?? "").trim(),
    ...(previousModel === "" ? {} : { previous: { model: previousModel, outcome: "failed", failureKind: failureKind === "model" ? "model" : "plumbing" } }),
    ...(Number.isFinite(samePremise) && samePremise > 0 ? { samePremiseFailures: samePremise } : {}),
    overlappingPaidAttempt,
  });
  if (!launch.allowed) return launch;
  const rate = MODEL_RATES[launch.model];
  if (rate === undefined) return { allowed: false, reason: "Fix: unknown model rate for " + launch.model };
  try {
    writeAttemptSelection(dir, {
      model: launch.model,
      reason: launch.reason,
      attemptCapUsd: rate.defaultCapUsd,
      totalCapUsd: TOTAL_BUILDER_BUDGET_USD,
      inputPerMillion: rate.inputPerMillion,
      outputPerMillion: rate.outputPerMillion,
      ...(rate.cachedInputPerMillion === undefined ? {} : { cachedInputPerMillion: rate.cachedInputPerMillion }),
      budgetKey: budgetKey(budget),
      previousKey,
      startUsage: recordedUsage,
    });
  } catch {
    return { allowed: false, reason: "Fix: the model selection could not be recorded before launch, so its cost cap cannot be enforced." };
  }
  return launch;
}

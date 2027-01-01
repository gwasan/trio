import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { DECISION_SECTIONS } from "../../gate/src/check-decisions.ts";
import type { TrustStage } from "./loop-health.ts";

export type AutomationConfig = {
  readonly multipleCandidates?: boolean;
  readonly candidates?: number;
  readonly playwrightHealer?: boolean;
  readonly criticModel?: boolean;
  readonly reviewerModel?: boolean;
  readonly triggers?: boolean;
  readonly scheduledRuns?: boolean;
  readonly mergeQueueAutomation?: boolean;
  readonly autoMerge?: boolean;
  readonly overrideDecisionRecord?: string;
};

function validOverride(repoRoot: string | undefined, recordPath: string | undefined): boolean {
  if (repoRoot === undefined || recordPath === undefined || recordPath.trim() === "") return false;
  const full = join(repoRoot, recordPath);
  if (!existsSync(full)) return false;
  const text = readFileSync(full, "utf8");
  for (const section of DECISION_SECTIONS) {
    if (!new RegExp("^## " + section + "\\s*$", "m").test(text)) return false;
  }
  return /## Date\s+\d{4}-\d{2}-\d{2}/m.test(text);
}

function enabled(value: unknown): boolean {
  return value !== undefined && value !== null && value !== false;
}

export function automationGateProblems(config: AutomationConfig, stage: TrustStage, repoRoot?: string): string[] {
  if (validOverride(repoRoot, config.overrideDecisionRecord)) return [];
  const problems: string[] = [];
  const highTrustEnabled: string[] = [];
  if (enabled(config.multipleCandidates) || (enabled(config.candidates) && !(Number(config.candidates) <= 1))) {
    highTrustEnabled.push("multipleCandidates");
  }
  if (enabled(config.playwrightHealer)) highTrustEnabled.push("playwrightHealer");
  if (enabled(config.criticModel)) highTrustEnabled.push("criticModel");
  if (enabled(config.reviewerModel)) highTrustEnabled.push("reviewerModel");

  if (stage === "low-trust") {
    for (const feature of highTrustEnabled) {
      problems.push("Fix: automation feature " + feature + " requires high-trust loop health (current stage: " + stage + ").");
    }
  }

  const factoryEnabled: string[] = [];
  if (enabled(config.triggers)) factoryEnabled.push("triggers");
  if (enabled(config.scheduledRuns)) factoryEnabled.push("scheduledRuns");
  if (enabled(config.mergeQueueAutomation)) factoryEnabled.push("mergeQueueAutomation");
  if (enabled(config.autoMerge)) factoryEnabled.push("autoMerge");

  if (stage !== "factory") {
    for (const feature of factoryEnabled) {
      problems.push("Fix: automation feature " + feature + " requires factory loop health (current stage: " + stage + ").");
    }
  }
  return problems;
}

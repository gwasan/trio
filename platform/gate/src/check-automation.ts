import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parse } from "yaml";

import { automationGateProblems, type AutomationConfig } from "../../workspace/src/automation-gate.ts";
import { summarizeLoopHealth, type TrustStage } from "../../workspace/src/loop-health.ts";
import { isDirectRun } from "./is-main.ts";

export function automationConfigFrom(root: string): AutomationConfig {
  const file = join(root, "trio.config.yaml");
  if (!existsSync(file)) return {};
  const parsed = parse(readFileSync(file, "utf8")) as { automation?: unknown } | null;
  if (parsed === null || typeof parsed !== "object" || parsed.automation === undefined || parsed.automation === null) return {};
  if (typeof parsed.automation !== "object") return {};
  return parsed.automation as AutomationConfig;
}

export function loopHealthStageFor(root: string): TrustStage {
  return summarizeLoopHealth(root).stage;
}

export function automationCheckProblems(root: string): string[] {
  return automationGateProblems(automationConfigFrom(root), loopHealthStageFor(root), root);
}

if (isDirectRun(import.meta.url)) {
  const root = process.cwd();
  const problems = automationCheckProblems(root);
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
  console.log("automation: ok (" + loopHealthStageFor(root) + ")");
}

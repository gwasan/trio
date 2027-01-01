import { existsSync, readdirSync, readFileSync } from "node:fs";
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
  const candidates = [root, join(root, "data")];
  const teams = join(root, "data", "teams");
  if (existsSync(teams)) {
    for (const name of readdirSync(teams).sort()) candidates.push(join(teams, name));
  }
  const stages: TrustStage[] = [];
  for (const dir of candidates) {
    if (!existsSync(join(dir, "loop-health"))) continue;
    stages.push(summarizeLoopHealth(dir).stage);
  }
  if (stages.length === 0) return "low-trust";
  if (stages.includes("low-trust")) return "low-trust";
  if (stages.includes("high-trust")) return "high-trust";
  return "factory";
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

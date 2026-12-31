import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";

export const DECISION_SECTIONS = ["Status", "Date", "Context", "Decision", "Evidence", "Consequences", "Supersedes"] as const;

export function decisionRecordProblems(root: string): string[] {
  const dir = join(root, "docs", "decisions");
  if (!existsSync(dir)) return ["Fix: docs/decisions is missing."];
  const files = readdirSync(dir).filter((name) => /^\d{4}-.+\.md$/.test(name)).sort();
  if (files.length === 0) return ["Fix: docs/decisions has no decision records."];
  const problems: string[] = [];
  for (const name of files) {
    const text = readFileSync(join(dir, name), "utf8");
    for (const section of DECISION_SECTIONS) {
      const heading = new RegExp("^## " + section + "\\s*$", "m");
      if (!heading.test(text)) problems.push("Fix: docs/decisions/" + name + " is missing the " + section + " section.");
    }
  }
  return problems;
}

if (isDirectRun(import.meta.url)) {
  const problems = decisionRecordProblems(repoRoot(import.meta.url));
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
  console.log("decisions: ok");
}

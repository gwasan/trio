import { writeFileSync } from "node:fs";

import { failingTeamFiles } from "./check-dynamic.ts";
import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";
import { KEPT_RULES, STRUCTURAL_RULES, type StructuralRule } from "./team-source.ts";

const mutationRoot = "platform/gate/fixtures/mutations";

export interface AblationRow {
  readonly rule: StructuralRule;
  readonly catches: number;
  readonly candidate: boolean;
}

/**
 * Turns each structural rule off once, reruns the mutation fixtures, and
 * reports a rule whose absence does not let any fixture through.
 * This function only reads. It does not edit a rule or a fixture.
 */
export function ablationReport(root: string): AblationRow[] {
  const fixtures = `${root}/${mutationRoot}`;
  const baseline = new Set(failingTeamFiles(fixtures));
  return STRUCTURAL_RULES.map((rule) => {
    const without = new Set(failingTeamFiles(fixtures, undefined, [rule]));
    let catches = 0;
    for (const file of baseline) {
      if (!without.has(file)) catches += 1;
    }
    return { rule, catches, candidate: catches === 0 };
  });
}

export function formatAblation(rows: readonly AblationRow[]): string {
  const lines = ["Ablation of structural gate rules. This report does not edit."];
  for (const row of rows) {
    lines.push(`${row.rule}: catches ${row.catches} mutation fixture${row.catches === 1 ? "" : "s"}`);
  }
  const candidates = rows.filter((row) => row.candidate).map((row) => row.rule);
  if (candidates.length === 0) lines.push("candidate for deletion: none");
  else lines.push(`candidate for deletion: ${candidates.join(", ")}`);
  const kept = KEPT_RULES.map((item) => `${item.rule}: ${item.why}`);
  if (kept.length > 0) lines.push(kept.join("\n"));
  return lines.join("\n");
}

if (isDirectRun(import.meta.url)) {
  const report = formatAblation(ablationReport(repoRoot(import.meta.url)));
  console.log(report);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary !== undefined && summary !== "") writeFileSync(summary, `${report}\n`, { flag: "a" });
}

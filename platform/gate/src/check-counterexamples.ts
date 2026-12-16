import { readFileSync } from "node:fs";
import { join } from "node:path";

import { bugCases } from "./bug-properties.ts";
import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";

export function counterexampleGaps(
  invariants: string,
  testSource: string,
  cases: readonly { readonly name: string; readonly known: boolean }[],
): string[] {
  const known = new Set(cases.filter((bug) => bug.known).map((bug) => bug.name));
  const problems: string[] = [];
  for (const line of invariants.split("\n")) {
    if (!line.includes("COUNTEREXAMPLE FOUND")) continue;
    const title = line.split("|")[1]?.trim() || line.trim();
    const names = [...line.matchAll(/`(bug:[^`]+)`/g)]
      .map((match) => match[1])
      .filter((name): name is string => name !== undefined);
    if (names.length === 0) {
      problems.push(`Fix: docs/invariants.md counterexample "${title}" has no locked property test.`);
      continue;
    }
    for (const name of names) {
      const locked = testSource.includes(`"${name}":`);
      if (!known.has(name) || !locked) {
        problems.push(
          `Fix: docs/invariants.md counterexample "${title}" names \`${name}\`, and that test is not a known-counterexample lock. A property that already holds does not lock this row.`,
        );
      }
    }
  }
  return problems;
}

if (isDirectRun(import.meta.url)) {
  const root = repoRoot(import.meta.url);
  const invariants = readFileSync(join(root, "docs/invariants.md"), "utf8");
  const tests = readFileSync(join(root, "platform/gate/tests/property-locks.ts"), "utf8");
  const problems = counterexampleGaps(invariants, tests, bugCases);
  if (problems.length === 0) {
    console.log("counterexamples: ok");
  } else {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
}

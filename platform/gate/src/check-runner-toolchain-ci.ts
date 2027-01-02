import { readFileSync } from "node:fs";
import { join } from "node:path";

import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";
import { ciDivergenceProblems, loadRunnerToolchain } from "./runner-toolchain.ts";

function main(): void {
  const root = repoRoot(import.meta.url);
  const declaration = loadRunnerToolchain(root);
  const workflow = readFileSync(join(root, ".github/workflows/gate.yml"), "utf8");
  const problems = ciDivergenceProblems(workflow, declaration);
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
  console.log("runner-toolchain-ci: ok");
}

if (isDirectRun(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Fix: the runner toolchain CI check failed.");
    process.exit(1);
  }
}

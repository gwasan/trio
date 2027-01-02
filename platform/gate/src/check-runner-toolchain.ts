import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";
import { loadRunnerToolchain, preflightProblems, probeRunnerToolchain } from "./runner-toolchain.ts";

function main(): void {
  const root = repoRoot(import.meta.url);
  const declaration = loadRunnerToolchain(root);
  const problems = preflightProblems(declaration, probeRunnerToolchain(root, declaration));
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
  console.log("runner-toolchain: ok");
}

if (isDirectRun(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Fix: the runner toolchain preflight failed.");
    process.exit(1);
  }
}

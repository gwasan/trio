import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";
import { nodeTestFiles, unlistedShardProblems } from "./test-shard.ts";

function main(): void {
  const root = repoRoot(import.meta.url);
  const problems = unlistedShardProblems(root);
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
  console.log(`test-shards: ok (${nodeTestFiles(root).length} files)`);
}

if (isDirectRun(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Fix: the test shard check failed.");
    process.exit(1);
  }
}

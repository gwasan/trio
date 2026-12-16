import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { repoScreenChecks, type SeeTarget } from "./check-browser.ts";
import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";

function gitHead(root: string): string {
  const result = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`Fix: git rev-parse HEAD failed. The mcp snapshot check fails closed.\n${result.stderr}`);
  }
  return result.stdout.trim();
}

function expectedText(target: SeeTarget): string {
  return target.kind === "text" ? target.text : target.name;
}

export function mcpSnapshotProblems(root: string): string[] {
  const { checks, problems } = repoScreenChecks(root);
  const sha = gitHead(root);
  for (const check of checks) {
    const relative = `test-results/${sha}/mcp/${check.id}-${sha}.snapshot.md`;
    const file = join(root, relative);
    if (!existsSync(file)) {
      problems.push(`Fix: ${check.id} has no mcp snapshot for commit ${sha}. Save ${relative}.`);
      continue;
    }
    const text = readFileSync(file, "utf8");
    if (text.trim() === "") {
      problems.push(`Fix: ${check.id} mcp snapshot ${relative} is empty.`);
      continue;
    }
    for (const target of check.see ?? []) {
      const expected = expectedText(target);
      if (!text.includes(expected)) {
        problems.push(`Fix: ${check.id} mcp snapshot does not show ${expected}.`);
      }
    }
  }
  return problems;
}

if (isDirectRun(import.meta.url)) {
  let problems: string[] = [];
  try {
    problems = mcpSnapshotProblems(repoRoot(import.meta.url));
  } catch (error) {
    const message = error instanceof Error ? error.message : "mcp snapshot check failed";
    problems = [message.startsWith("Fix:") ? message : `Fix: ${message}`];
  }
  if (problems.length === 0) {
    console.log("mcp-snapshot: ok");
  } else {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
}

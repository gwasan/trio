import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { hasRealTestCall } from "./check-evidence.ts";
import { isDirectRun } from "./is-main.ts";
import { gitHas, resolveHead } from "./pr-diff.ts";
import { repoRoot } from "./repo-root.ts";
import { gateTestFiles } from "./run-tests.ts";
import { parseSpec, readTeamSpecs, type EvidenceItem } from "./spec-front.ts";

function badRef(ref: string): boolean {
  return ref.trim() === "" || ref.startsWith("/") || ref.includes("\\") || ref.split("/").includes("..");
}

export function namedEvidenceProblems(
  specs: readonly { readonly path: string; readonly text: string }[],
  head: string,
  exists: (path: string, commit: string) => boolean,
): string[] {
  const problems: string[] = [];
  for (const spec of specs) {
    const parsed = parseSpec(spec.text, spec.path);
    if (!parsed.ok) {
      problems.push(parsed.problem);
      continue;
    }
    if (parsed.evidence === undefined || parsed.evidence.length === 0) {
      problems.push(
        `Fix: ${spec.path} has no evidence list. Name each item as { kind: test|screenshot|trace|file, ref }. A test ref is a file the gate runs. A screenshot, trace, or file ref is stored at evidence/<commit>/<ref>.`,
      );
      continue;
    }
    for (const item of parsed.evidence) problems.push(...itemProblems(spec.path, item, head, exists));
  }
  return problems;
}

function itemProblems(
  file: string,
  item: EvidenceItem,
  head: string,
  exists: (path: string, commit: string) => boolean,
): string[] {
  if (badRef(item.ref)) {
    return [`Fix: ${file} evidence ${item.kind} ref is not a relative path.`];
  }
  const path = item.kind === "test" ? item.ref : `evidence/${head}/${item.ref}`;
  if (exists(path, head)) return [];
  return [
    `Fix: ${file} evidence ${item.kind} ${item.ref} does not exist for commit ${head}. ${
      item.kind === "test" ? "The test has to be in that commit and in the gate run." : `Put the file at evidence/${head}/${item.ref}.`
    }`,
  ];
}

export function repoEvidenceProblems(root: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const head = resolveHead(root, env);
  const runs = new Set(gateTestFiles(root));
  const exists = (path: string, commit: string): boolean => {
    if (path.startsWith("evidence/")) {
      return existsSync(join(root, path)) || gitHas(root, commit, path);
    }
    if (!runs.has(path) || !gitHas(root, commit, path)) return false;
    const absolute = join(root, path);
    if (!existsSync(absolute)) return false;
    return hasRealTestCall(readFileSync(absolute, "utf8"));
  };
  return namedEvidenceProblems(readTeamSpecs(root), head, exists);
}

if (isDirectRun(import.meta.url)) {
  try {
    const problems = repoEvidenceProblems(repoRoot(import.meta.url));
    if (problems.length === 0) {
      console.log("evidence: ok");
    } else {
      for (const problem of problems) console.error(problem);
      process.exit(1);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "evidence check failed";
    console.error(message.startsWith("Fix:") ? message : `Fix: ${message}`);
    process.exit(1);
  }
}

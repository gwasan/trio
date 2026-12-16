import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { hasRealTestCall } from "./check-evidence.ts";
import { isDirectRun } from "./is-main.ts";
import { fileAt, headRef, pathsAt, resolveBase } from "./pr-diff.ts";
import { repoRoot } from "./repo-root.ts";
import { gateTestFiles } from "./run-tests.ts";
import { canonicalChecks, isTeamSpecPath, parseSpec, readTeamSpecs, type AcceptanceCheck } from "./spec-front.ts";

const testLike = /\.(?:test|spec)\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/;

export function isBuildBranch(ref: string): boolean {
  return /^work\/[a-z0-9-]+\/.+/.test(ref);
}

export function acceptanceProblemsForSpecs(
  specs: readonly { readonly path: string; readonly text: string }[],
  runs: ReadonlySet<string>,
  body: (testPath: string) => string | undefined,
): string[] {
  const problems: string[] = [];
  for (const spec of specs) {
    const parsed = parseSpec(spec.text, spec.path);
    if (!parsed.ok) {
      problems.push(parsed.problem);
      continue;
    }
    for (const check of parsed.checks) problems.push(...checkProblems(spec.path, check, runs, body));
  }
  return problems;
}

function checkProblems(
  file: string,
  check: AcceptanceCheck,
  runs: ReadonlySet<string>,
  body: (testPath: string) => string | undefined,
): string[] {
  if (check.says.trim() === "") {
    return [`Fix: ${file} acceptance check ${check.number} has no text.`];
  }
  if (check.test.trim() === "" || !testLike.test(check.test) || check.test.split("/").includes("..")) {
    return [`Fix: ${file} acceptance check ${check.number} does not name a test.`];
  }
  if (!runs.has(check.test)) {
    return [`Fix: ${file} acceptance check ${check.number} names ${check.test}, and the gate does not run that test.`];
  }
  const text = body(check.test);
  if (text === undefined) {
    return [`Fix: ${file} acceptance check ${check.number} names ${check.test}, and the gate does not run that test.`];
  }
  if (!hasRealTestCall(text)) {
    return [`Fix: ${file} acceptance check ${check.number} names ${check.test}, and that file has no test call.`];
  }
  return [];
}

export function lockedCheckProblems(
  branch: string,
  changes: readonly { readonly path: string; readonly base: string | undefined; readonly head: string | undefined }[],
): string[] {
  if (!isBuildBranch(branch)) return [];
  const problems: string[] = [];
  for (const change of changes) {
    if (change.base === undefined) continue;
    const before = parseSpec(change.base, change.path);
    const after = change.head === undefined ? undefined : parseSpec(change.head, change.path);
    const beforeText = before.ok ? canonicalChecks(before.checks) : change.base;
    const afterText = after === undefined ? "" : after.ok ? canonicalChecks(after.checks) : (change.head ?? "");
    if (beforeText === afterText) continue;
    problems.push(
      `Fix: ${change.path} acceptance-check text changed on build branch ${branch}. A build pull request cannot edit the acceptance checks of an existing spec. Changing a check needs a new spec pull request.`,
    );
  }
  return problems;
}

function namesAt(root: string, rev: string): readonly string[] {
  return pathsAt(root, rev).filter(
    (path) => isTeamSpecPath(path) && !path.replaceAll("\\", "/").startsWith("platform/gate/fixtures/"),
  );
}

export function acceptanceProblems(root: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const specs = readTeamSpecs(root);
  const runs = new Set(gateTestFiles(root));
  const body = (testPath: string): string | undefined => {
    const absolute = join(root, testPath);
    if (!existsSync(absolute)) return undefined;
    return readFileSync(absolute, "utf8");
  };
  const problems = acceptanceProblemsForSpecs(specs, runs, body);
  const branch = headRef(root, env);
  const base = resolveBase(root, env);
  if (!isBuildBranch(branch) || base === "") return problems;
  const changes: { path: string; base: string | undefined; head: string | undefined }[] = specs.map((spec) => ({
    path: spec.path,
    base: fileAt(root, base, spec.path),
    head: spec.text,
  }));
  for (const path of namesAt(root, base)) {
    if (specs.some((spec) => spec.path === path)) continue;
    changes.push({ path, base: fileAt(root, base, path), head: undefined });
  }
  problems.push(...lockedCheckProblems(branch, changes));
  return problems;
}

if (isDirectRun(import.meta.url)) {
  try {
    const problems = acceptanceProblems(repoRoot(import.meta.url));
    if (problems.length === 0) {
      console.log("acceptance: ok");
    } else {
      for (const problem of problems) console.error(problem);
      process.exit(1);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "acceptance check failed";
    console.error(message.startsWith("Fix:") ? message : `Fix: ${message}`);
    process.exit(1);
  }
}

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { TRIO_GIT_BUILD_KEY } from "../../../packages/cli/src/git-build.ts";

function listFiles(root: string, dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      listFiles(root, path, out);
      continue;
    }
    out.push(path.slice(root.length + 1).replaceAll("\\", "/"));
  }
}

function sameBytes(left: string, right: string): boolean {
  return readFileSync(left).equals(readFileSync(right));
}

/** pnpm 10.33.4 names trio. pnpm 12 names the git repository. The rest of the file stays the template. */
function workspaceAllowBuildsMatches(actual: string, template: string): boolean {
  if (actual === template) return true;
  const pnpm12 = template.replace("  trio: true\n", `  "${TRIO_GIT_BUILD_KEY}": true\n`);
  return actual === pnpm12;
}

function filesUnder(root: string): string[] {
  const out: string[] = [];
  listFiles(root, root, out);
  return out.sort();
}

function stacksDrift(appRoot: string, trioRoot: string): string | undefined {
  const actualRoot = join(appRoot, "config/stacks");
  if (!existsSync(actualRoot)) return undefined;
  const expectedRoot = join(trioRoot, "config/stacks");
  const expected = filesUnder(expectedRoot);
  const actual = filesUnder(actualRoot);
  const message = "Fix: config/stacks does not match the platform profiles. Restore the copy shipped with trio, or remove config/stacks.";
  if (expected.length !== actual.length || expected.some((rel, index) => rel !== actual[index])) return message;
  for (const rel of expected) {
    if (!sameBytes(join(expectedRoot, rel), join(actualRoot, rel))) return message;
  }
  return undefined;
}

export function platformDriftProblems(appRoot: string, trioRoot: string): string[] {
  const problems: string[] = [];
  const template = join(trioRoot, "template/app");
  const turbo = join(appRoot, "turbo.json");
  if (existsSync(turbo) && !sameBytes(turbo, join(template, "turbo.json"))) {
    problems.push(
      "Fix: turbo.json does not match the platform template. Restore template/app/turbo.json. The gate generates build, test, lint, and typecheck.",
    );
  }
  const workspace = join(appRoot, "pnpm-workspace.yaml");
  const workspaceTemplate = join(template, "pnpm-workspace.yaml");
  if (!existsSync(workspace) || !workspaceAllowBuildsMatches(readFileSync(workspace, "utf8"), readFileSync(workspaceTemplate, "utf8"))) {
    problems.push("Fix: pnpm-workspace.yaml does not match the platform template. Restore template/app/pnpm-workspace.yaml.");
  }
  const stacks = stacksDrift(appRoot, trioRoot);
  if (stacks !== undefined) problems.push(stacks);
  return problems;
}

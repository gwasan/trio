import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { omitTrioPrepareAllow, TRIO_GIT_BUILD_KEY } from "../../../packages/cli/src/git-build.ts";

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

function prebuiltTrio(appRoot: string): boolean {
  const file = join(appRoot, "package.json");
  if (!existsSync(file)) return false;
  try {
    const spec = (JSON.parse(readFileSync(file, "utf8")) as { dependencies?: { trio?: string } }).dependencies?.trio;
    return typeof spec === "string" && (spec.includes(".tgz") || spec.startsWith("https://") || spec.startsWith("http://"));
  } catch {
    return false;
  }
}

/** pnpm 10.33.4 names trio. pnpm 12 names the git repository. A packed tarball drops that line. */
function workspaceExpected(actual: string, template: string, prebuilt: boolean): string {
  if (prebuilt) return omitTrioPrepareAllow(template);
  if (actual.includes(TRIO_GIT_BUILD_KEY)) return template.replace("  trio: true\n", `  "${TRIO_GIT_BUILD_KEY}": true\n`);
  return template;
}

function excludeEntries(text: string): string[] {
  const entries: string[] = [];
  let skipping = false;
  for (const line of text.split("\n")) {
    if (!skipping && line.startsWith("minimumReleaseAgeExclude:")) {
      skipping = true;
      continue;
    }
    if (!skipping) continue;
    const item = /^ {2}- (.*)$/.exec(line);
    if (item === null) {
      skipping = false;
      continue;
    }
    const value = item[1] ?? "";
    entries.push(value.replaceAll(/^"|"$/g, ""));
  }
  return entries;
}

function withoutReleaseAgeExclude(text: string): string {
  const kept: string[] = [];
  let skipping = false;
  for (const line of text.split("\n")) {
    if (!skipping && line.startsWith("minimumReleaseAgeExclude:")) {
      skipping = true;
      continue;
    }
    if (skipping) {
      if (line.startsWith("  - ") || line.trim() === "") continue;
      skipping = false;
    }
    kept.push(line);
  }
  return `${kept.join("\n").replaceAll(/\n{3,}/g, "\n\n").trim()}\n`;
}

function releaseAgeMessage(packages: readonly string[]): string {
  const list = packages.join(", ");
  const verb = packages.length === 1 ? "is" : "are";
  const pronoun = packages.length === 1 ? "it" : "them";
  const noun = packages.length === 1 ? "that package" : "those packages";
  return `Fix: ${list} ${verb} younger than pnpm's release-age window, so pnpm added ${pronoun} to minimumReleaseAgeExclude in pnpm-workspace.yaml. Pin ${noun} to a version published more than a day ago.`;
}

function workspaceProblem(actual: string, template: string, prebuilt: boolean): string | undefined {
  const expected = workspaceExpected(actual, template, prebuilt);
  if (actual === expected) return undefined;
  const extras = excludeEntries(actual).filter((entry) => !excludeEntries(expected).includes(entry));
  if (extras.length > 0 && withoutReleaseAgeExclude(actual) === withoutReleaseAgeExclude(expected)) {
    return releaseAgeMessage(extras);
  }
  if (extras.length > 0) {
    return `${releaseAgeMessage(extras)} Restore template/app/pnpm-workspace.yaml.`;
  }
  return "Fix: pnpm-workspace.yaml does not match the platform template. Restore template/app/pnpm-workspace.yaml.";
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
  const workspaceText = existsSync(workspace) ? readFileSync(workspace, "utf8") : "";
  const workspaceMessage = existsSync(workspace)
    ? workspaceProblem(workspaceText, readFileSync(workspaceTemplate, "utf8"), prebuiltTrio(appRoot))
    : "Fix: pnpm-workspace.yaml does not match the platform template. Restore template/app/pnpm-workspace.yaml.";
  if (workspaceMessage !== undefined) problems.push(workspaceMessage);
  const stacks = stacksDrift(appRoot, trioRoot);
  if (stacks !== undefined) problems.push(stacks);
  return problems;
}

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";

import { forbiddenClaimProblems } from "./check-claims.ts";
import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";
import { readScanRoots } from "./scan-roots.ts";
import { builtinHint, isDeclaredBuildOutput, readTeamStack } from "./stack-profile.ts";
import { commentProblems } from "./check-comments.ts";
import { analyzeTeamFiles, locateTeam, rulesForTeamFile, teamFileClass, type TeamFile } from "./team-source.ts";

function readAllowedImports(start: string): readonly string[] {
  let dir = start;
  for (let hop = 0; hop < 8; hop += 1) {
    const path = join(dir, "config/allowed-imports.txt");
    if (existsSync(path)) {
      return readFileSync(path, "utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "" && !line.startsWith("#"));
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return [];
}

function stackLookup(root: string): (fileRel: string) => string {
  const cache = new Map<string, string>();
  return (fileRel) => {
    const located = locateTeam(fileRel);
    if (located === undefined || (located.area !== "api" && located.area !== "web")) return "plain";
    const key = `${located.prefix}\0${located.team}\0${located.area}`;
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    const base = located.prefix === "" ? root : join(root, located.prefix);
    const stack = readTeamStack(base, located.team, located.area);
    cache.set(key, stack);
    return stack;
  };
}

function walk(dir: string, root: string, files: string[], stackFor: (fileRel: string) => string): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".turbo" || name === ".pnpm-shared-store") continue;
    const path = join(dir, name);
    const rel = relative(root, path).replaceAll("\\", "/");
    if (isDeclaredBuildOutput(root, rel)) continue;
    if (rel === "platform/gate/fixtures" || rel.startsWith("platform/gate/fixtures/")) continue;
    const info = statSync(path);
    if (info.isDirectory()) {
      walk(path, root, files, stackFor);
      continue;
    }
    if (name === ".gitkeep" && info.size === 0) continue;
    const kind = teamFileClass(rel, stackFor(rel));
    if (kind === "data" || kind === "asset") continue;
    files.push(path);
  }
}

function fix(display: string, name: string, hint: string | undefined): string {
  const base = `Fix: ${display} uses ${name}. That can load another team's internal file without a static import. This ban applies to team folders only (apps/<team>/api, apps/<team>/web, and config/teams/), not platform/. Change the import to src/public.ts. That is the only public file the team's stack profile lists.`;
  return hint === undefined ? base : `${base} ${hint}`;
}

function teamFiles(root: string, stackFor: (fileRel: string) => string): TeamFile[] {
  const paths: string[] = [];
  for (const area of ["config/teams", ...readScanRoots(root)]) {
    const dir = join(root, area);
    if (!existsSync(dir)) continue;
    walk(dir, root, paths, stackFor);
  }
  return paths.map((file) => ({
    fileRel: relative(root, file).replaceAll("\\", "/"),
    text: readFileSync(file, "utf8"),
  }));
}

export function failingTeamFiles(root: string, allowRoot = root, disabled: readonly string[] = []): string[] {
  const stackFor = stackLookup(root);
  const files = teamFiles(root, stackFor);
  const allowed = readAllowedImports(allowRoot);
  const findings = analyzeTeamFiles(files, allowed, disabled, stackFor);
  return [...findings.entries()].filter(([, names]) => names.length > 0).map(([file]) => file).sort();
}

export function dynamicBypassProblems(root: string, allowRoot = root, disabled: readonly string[] = []): string[] {
  const stackFor = stackLookup(root);
  const files = teamFiles(root, stackFor);
  const allowed = readAllowedImports(allowRoot);
  const findings = analyzeTeamFiles(files, allowed, disabled, stackFor);
  const problems: string[] = [];
  for (const file of files) {
    const context = rulesForTeamFile(file.fileRel, stackFor(file.fileRel));
    for (const name of findings.get(file.fileRel) ?? []) {
      problems.push(fix(file.fileRel, name, builtinHint(context.rules, context.relative, name)));
    }
  }
  return problems;
}

if (isDirectRun(import.meta.url)) {
  const root = repoRoot(import.meta.url);
  const problems = [
    ...dynamicBypassProblems(root),
    ...commentProblems(root),
    ...forbiddenClaimProblems(root),
  ];
  if (problems.length === 0) {
    console.log("dynamic: ok");
  } else {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
}

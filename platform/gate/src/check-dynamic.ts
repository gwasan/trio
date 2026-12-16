import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";

import { forbiddenClaimProblems } from "./check-claims.ts";
import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";
import { readScanRoots } from "./scan-roots.ts";
import { analyzeTeamFiles, dataExtensions, type TeamFile } from "./team-source.ts";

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

function walk(dir: string, root: string, files: string[]): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules") continue;
    const path = join(dir, name);
    const rel = relative(root, path);
    if (rel === "platform/gate/fixtures" || rel.startsWith("platform/gate/fixtures/")) continue;
    const info = statSync(path);
    if (info.isDirectory()) {
      walk(path, root, files);
      continue;
    }
    if (name === ".gitkeep" && info.size === 0) continue;
    if (dataExtensions.has(extnameOf(name))) continue;
    files.push(path);
  }
}

function extnameOf(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "";
  return name.slice(dot);
}

function fix(display: string, name: string): string {
  return `Fix: ${display} uses ${name}. That can load another team's internal file without a static import. This ban applies to team folders only (apis/, screens/, and config/teams/), not platform/. Use the public entry point (apis/<team>/src/index.ts or screens/<team>/src/index.ts).`;
}

function teamFiles(root: string): TeamFile[] {
  const paths: string[] = [];
  for (const area of ["config/teams", ...readScanRoots(root)]) {
    const dir = join(root, area);
    if (!existsSync(dir)) continue;
    walk(dir, root, paths);
  }
  return paths.map((file) => ({
    fileRel: relative(root, file).replaceAll("\\", "/"),
    text: readFileSync(file, "utf8"),
  }));
}

export function failingTeamFiles(root: string, allowRoot = root, disabled: readonly string[] = []): string[] {
  const files = teamFiles(root);
  const allowed = readAllowedImports(allowRoot);
  const findings = analyzeTeamFiles(files, allowed, disabled);
  return [...findings.entries()].filter(([, names]) => names.length > 0).map(([file]) => file).sort();
}

export function dynamicBypassProblems(root: string, allowRoot = root, disabled: readonly string[] = []): string[] {
  const files = teamFiles(root);
  const allowed = readAllowedImports(allowRoot);
  const findings = analyzeTeamFiles(files, allowed, disabled);
  const problems: string[] = [];
  for (const file of files) {
    for (const name of findings.get(file.fileRel) ?? []) {
      problems.push(fix(file.fileRel, name));
    }
  }
  return problems;
}

if (isDirectRun(import.meta.url)) {
  const root = repoRoot(import.meta.url);
  const problems = [...dynamicBypassProblems(root), ...forbiddenClaimProblems(root)];
  if (problems.length === 0) {
    console.log("dynamic: ok");
  } else {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
}

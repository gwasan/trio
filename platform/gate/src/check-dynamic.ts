import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";

import { forbiddenClaimProblems } from "./check-claims.ts";
import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";
import { dataExtensions, teamSourceFindings } from "./team-source.ts";

const areas = ["apis", "screens", "config/teams"];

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

export function dynamicBypassProblems(root: string, allowRoot = root): string[] {
  const files: string[] = [];
  for (const area of areas) walk(join(root, area), root, files);
  const allowed = readAllowedImports(allowRoot);
  const problems: string[] = [];
  for (const file of files) {
    const display = relative(root, file).replaceAll("\\", "/");
    for (const name of teamSourceFindings(readFileSync(file, "utf8"), display, allowed)) {
      problems.push(fix(display, name));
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

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { isDeclaredBuildOutput } from "./stack-profile.ts";

const claimed = ["me", "m0"].join("");
const areas = ["specs", "config", "platform", "spikes", "deploy", "screens", "apis", "template", "packages"];

function skip(root: string, rel: string): boolean {
  if (rel.includes("node_modules") || isDeclaredBuildOutput(root, rel)) return true;
  if (rel.includes("/tests/") || rel.endsWith(".test.ts") || rel.includes("/fixtures/")) return true;
  if (rel.includes("pnpm-lock") || rel.endsWith(".lock")) return true;
  return false;
}

function walk(dir: string, root: string, files: string[]): void {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".pnpm-shared-store") continue;
    const path = join(dir, name);
    const rel = relative(root, path).replaceAll("\\", "/");
    if (isDeclaredBuildOutput(root, rel) || skip(root, rel)) continue;
    if (statSync(path).isDirectory()) {
      walk(path, root, files);
      continue;
    }
    if (/\.(md|yaml|yml|ts|mjs|json|txt)$/.test(name)) files.push(path);
  }
}

/** Fails when a spec, config, or source file claims the removed memory product. */
export function forbiddenClaimProblems(root: string): string[] {
  const files: string[] = [];
  for (const area of areas) {
    const dir = join(root, area);
    if (existsSync(dir)) walk(dir, root, files);
  }
  const readme = join(root, "README.md");
  if (existsSync(readme)) files.push(readme);
  const problems: string[] = [];
  for (const file of files) {
    const rel = relative(root, file).replaceAll("\\", "/");
    if (skip(root, rel)) continue;
    if (readFileSync(file, "utf8").toLowerCase().includes(claimed)) {
      problems.push(`Fix: ${rel} claims ${claimed}. Memory is SQLite.`);
    }
  }
  return problems;
}

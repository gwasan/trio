import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";

const rules = [
  { name: "process.getBuiltinModule", pattern: /\bprocess\.getBuiltinModule\b/ },
  { name: "import.meta.resolve", pattern: /\bimport\.meta\.resolve\b/ },
  { name: "a computed import()", pattern: /\bimport\s*\(\s*(?!['"]|`[^`$]*`)/ },
] as const;

function walk(dir: string, files: string[]): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "fixtures") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      walk(path, files);
      continue;
    }
    if (name.endsWith(".ts") || name.endsWith(".tsx")) files.push(path);
  }
}

export function dynamicBypassProblems(root: string): string[] {
  const files: string[] = [];
  for (const area of ["apis", "screens"]) walk(join(root, area), files);
  const problems: string[] = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const display = relative(root, file);
    for (const rule of rules) {
      if (!rule.pattern.test(text)) continue;
      problems.push(
        `Fix: ${display} uses ${rule.name}. That can load another team's internal file without a static import. Use the public entry point (apis/<team>/src/index.ts or screens/<team>/src/index.ts).`,
      );
    }
  }
  return problems;
}

if (isDirectRun(import.meta.url)) {
  const problems = dynamicBypassProblems(repoRoot(import.meta.url));
  if (problems.length === 0) {
    console.log("dynamic: ok");
  } else {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
}

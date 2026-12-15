import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";

const allowedChildOptions = new Set(["rootDir", "outDir", "types", "lib", "noEmit"]);

type Tsconfig = {
  extends?: unknown;
  compilerOptions?: Record<string, unknown>;
};

export type StrictProblem = { readonly file: string; readonly message: string };

function extendsBase(root: string, file: string, extendsPath: string): boolean {
  const expected = join(root, "platform/tsconfig/base.json");
  try {
    return realpathSync(resolve(dirname(file), extendsPath)) === realpathSync(expected);
  } catch {
    return false;
  }
}

function walk(dir: string, found: string[]): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "fixtures" || name === "dist") continue;
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) {
      walk(path, found);
      continue;
    }
    if (name === "tsconfig.json") found.push(path);
  }
}

function readJson(path: string): Tsconfig {
  return JSON.parse(readFileSync(path, "utf8")) as Tsconfig;
}

export function inspectTsconfig(root: string, file: string): readonly StrictProblem[] {
  const problems: StrictProblem[] = [];
  const display = relative(root, file);
  let parsed: Tsconfig;
  try {
    parsed = readJson(file);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "unreadable";
    return [
      {
        file: display,
        message: `Fix: ${display} is not JSON (${detail}). Team tsconfig files extend platform/tsconfig/base.json and contain no comments.`,
      },
    ];
  }
  const extendsPath = parsed.extends;
  if (typeof extendsPath !== "string" || !extendsBase(root, file, extendsPath)) {
    problems.push({
      file: display,
      message: `Fix: ${display} must extend platform/tsconfig/base.json. A team cannot supply its own strict settings.`,
    });
  }
  const options = parsed.compilerOptions ?? {};
  for (const key of Object.keys(options)) {
    if (!allowedChildOptions.has(key)) {
      problems.push({
        file: display,
        message: `Fix: delete compilerOptions.${key} from ${display}. Strict settings, including strict and noUncheckedIndexedAccess, come from platform/tsconfig/base.json and a team cannot restate or turn them off.`,
      });
    }
  }
  if (options.noEmit === false) {
    problems.push({
      file: display,
      message: `Fix: do not set noEmit to false in ${display}.`,
    });
  }
  return problems;
}

export function checkStrict(root: string): readonly StrictProblem[] {
  const problems: StrictProblem[] = [];
  const configs: string[] = [];
  for (const dir of ["apis", "screens", "platform"]) {
    walk(join(root, dir), configs);
  }
  configs.push(join(root, "tsconfig.json"));
  const base = join(root, "platform/tsconfig/base.json");

  for (const file of configs) {
    if (file === base) continue;
    problems.push(...inspectTsconfig(root, file));
  }

  scanSuppressions(join(root, "apis"), root, problems);
  scanSuppressions(join(root, "screens"), root, problems);
  return problems;
}

export function suppressionProblems(dir: string): readonly StrictProblem[] {
  const problems: StrictProblem[] = [];
  if (existsSync(dir)) scanSuppressions(dir, dir, problems);
  return problems;
}

function scanSuppressions(dir: string, root: string, problems: StrictProblem[]): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "fixtures") continue;
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) {
      scanSuppressions(path, root, problems);
      continue;
    }
    if (!name.endsWith(".ts") && !name.endsWith(".tsx")) continue;
    const text = readFileSync(path, "utf8");
    if (!/@ts-(?:nocheck|ignore|expect-error)\b/.test(text)) continue;
    problems.push({
      file: relative(root, path),
      message: `Fix: remove the TypeScript suppression in ${relative(root, path)}. Strict checking is owned by platform/tsconfig/base.json.`,
    });
  }
}

if (isDirectRun(import.meta.url)) {
  const problems = checkStrict(repoRoot(import.meta.url));
  if (problems.length === 0) {
    console.log("strict: ok");
  } else {
    for (const problem of problems) console.error(problem.message);
    process.exit(1);
  }
}

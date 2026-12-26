import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";
import { areaRules, isDeclaredBuildOutput, readTeamStack } from "./stack-profile.ts";

const allowedChildOptions = new Set(["rootDir", "outDir", "types", "lib", "noEmit"]);

type Tsconfig = {
  extends?: unknown;
  compilerOptions?: Record<string, unknown>;
};

export type StrictProblem = { readonly file: string; readonly message: string };

function sameFile(left: string, right: string): boolean {
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return false;
  }
}

function extendsBase(root: string, file: string, extendsPath: string): boolean {
  let resolved: string;
  try {
    resolved = realpathSync(resolve(dirname(file), extendsPath));
  } catch {
    return false;
  }
  const candidates = [
    join(root, "platform/tsconfig/base.json"),
    join(root, "node_modules/trio/platform/tsconfig/base.json"),
    join(dirname(fileURLToPath(import.meta.url)), "../../tsconfig/base.json"),
  ];
  return candidates.some((candidate) => sameFile(candidate, resolved));
}

function walk(dir: string, root: string, found: string[]): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "fixtures" || name === ".pnpm-shared-store") continue;
    const path = join(dir, name);
    const rel = relative(root, path).replaceAll("\\", "/");
    if (isDeclaredBuildOutput(root, rel)) continue;
    const stat = statSync(path);
    if (stat.isDirectory()) {
      walk(path, root, found);
      continue;
    }
    if (name === "tsconfig.json") found.push(path);
  }
}

function stackCompilerOptions(root: string, file: string): ReadonlyMap<string, readonly (string | boolean)[]> {
  const rel = relative(root, file).replaceAll("\\", "/");
  const match = /^(?:template\/fixtures\/demo\/)?apps\/([^/]+)\/(api|web)\/tsconfig\.json$/.exec(rel);
  const team = match?.[1];
  const area = match?.[2];
  if ((area !== "api" && area !== "web") || team === undefined) return new Map();
  const rules = areaRules(readTeamStack(root, team, area), area);
  return new Map(rules.compilerOptions.map((option) => [option.name, option.values]));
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
  const extras = stackCompilerOptions(root, file);
  for (const key of Object.keys(options)) {
    if (allowedChildOptions.has(key)) continue;
    const allowedValues = extras.get(key);
    if (allowedValues === undefined) {
      problems.push({
        file: display,
        message: `Fix: delete compilerOptions.${key} from ${display}. Strict settings, including strict and noUncheckedIndexedAccess, come from platform/tsconfig/base.json and a team cannot restate or turn them off.`,
      });
      continue;
    }
    const value = options[key];
    const listed = typeof value === "string" || typeof value === "boolean";
    if (!listed || !allowedValues.some((item) => item === value)) {
      problems.push({
        file: display,
        message: `Fix: compilerOptions.${key} in ${display} must be ${allowedValues.map(String).join(" or ")}. The stack profile lists the allowed values.`,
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
  for (const dir of ["apps", "platform", "packages", "migrations"]) {
    walk(join(root, dir), root, configs);
  }
  walk(join(root, "template/fixtures/demo/apps"), root, configs);
  configs.push(join(root, "tsconfig.json"));
  const base = join(root, "platform/tsconfig/base.json");

  for (const file of configs) {
    if (file === base) continue;
    if (!existsSync(file)) continue;
    problems.push(...inspectTsconfig(root, file));
  }

  for (const dir of [
    "apps",
    "packages",
    "migrations",
    "template/fixtures/demo/apps",
  ]) {
    scanSuppressions(join(root, dir), root, problems);
  }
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
    if (name === "node_modules" || name === "fixtures" || name === ".pnpm-shared-store") continue;
    const path = join(dir, name);
    const rel = relative(root, path).replaceAll("\\", "/");
    if (isDeclaredBuildOutput(root, rel)) continue;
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

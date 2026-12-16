import { spawnSync } from "node:child_process";
import { existsSync, globSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";

import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";

const nodeTestGlobs = [
  "apis/**/tests/**/*.test.ts",
  "screens/**/tests/**/*.test.ts",
  "platform/**/tests/**/*.test.ts",
];
const manifestPath = "platform/gate/test-manifest.txt";
const testLike = /\.(?:test|spec)\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/;

function testEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("NODE_TEST_")) delete env[key];
  }
  return env;
}

function nodeTestFiles(root: string): string[] {
  return globSync(nodeTestGlobs, { cwd: root }).sort();
}

function walk(dir: string, root: string, visit: (rel: string, name: string) => void): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git" || name === "dist") continue;
    const path = join(dir, name);
    const rel = relative(root, path);
    if (rel === "platform/gate/fixtures") continue;
    if (statSync(path).isDirectory()) {
      walk(path, root, visit);
      continue;
    }
    visit(rel, name);
  }
}

function playwrightConfigFiles(root: string): string[] {
  const found: string[] = [];
  walk(root, root, (rel, name) => {
    if (name.startsWith("playwright.config.")) found.push(rel);
  });
  return found;
}

function playwrightRunFiles(root: string): string[] {
  const configPath = join(root, "playwright.config.ts");
  if (!existsSync(configPath)) return [];
  const text = readFileSync(configPath, "utf8");
  const dir = /testDir:\s*["']([^"']+)["']/.exec(text)?.[1]?.replace(/^\.\//, "");
  const match = /testMatch:\s*["']([^"']+)["']/.exec(text)?.[1];
  if (dir === undefined || match === undefined) return [];
  return globSync(join(dir, match), { cwd: root });
}

function teamTestFiles(root: string): string[] {
  const found: string[] = [];
  for (const area of ["apis", "screens"]) {
    walk(join(root, area), root, (rel, name) => {
      if (testLike.test(name)) found.push(rel);
    });
  }
  return found;
}

function readBalanced(text: string, openIndex: number): string | null {
  let depth = 0;
  let quote: string | null = null;
  let escaped = false;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === undefined) return null;
    if (quote !== null) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return text.slice(openIndex + 1, i);
    }
  }
  return null;
}

function retriesValueIsZero(text: string, index: number): boolean {
  let i = index;
  while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i += 1;
  if (text[i] !== "0") return false;
  const next = text[i + 1];
  return next === undefined || !/[0-9A-Za-z_.$]/.test(next);
}

function hasNonZeroRetries(text: string): boolean {
  let from = 0;
  while (from < text.length) {
    const at = text.indexOf("retries", from);
    if (at < 0) return false;
    const before = text[at - 1];
    const after = text[at + "retries".length];
    const quoted = (before === '"' || before === "'") && after === before;
    const bare = before !== undefined && !/[A-Za-z0-9_$]/.test(before) && (after === undefined || !/[A-Za-z0-9_$]/.test(after));
    const bareStart = before === undefined && (after === undefined || !/[A-Za-z0-9_$]/.test(after));
    if (quoted || bare || bareStart) {
      let i = at + "retries".length;
      if (quoted) i += 1;
      while (text[i] === " " || text[i] === "\n" || text[i] === "\t") i += 1;
      if (text[i] === ":" && !retriesValueIsZero(text, i + 1)) return true;
    }
    from = at + "retries".length;
  }
  return false;
}

function retryRegions(text: string, file: string): string[] {
  if (basename(file).startsWith("playwright.config.")) return [text];
  const regions: string[] = [];
  const marker = "describe.configure";
  let from = 0;
  while (from < text.length) {
    const at = text.indexOf(marker, from);
    if (at < 0) break;
    let i = at + marker.length;
    while (text[i] === " " || text[i] === "\n" || text[i] === "\t") i += 1;
    if (text[i] !== "(") {
      from = at + marker.length;
      continue;
    }
    const argument = readBalanced(text, i);
    if (argument === null) break;
    regions.push(argument);
    from = i + argument.length + 1;
  }
  return regions;
}

export function configuredRetryProblems(text: string, file: string): string[] {
  for (const region of retryRegions(text, file)) {
    if (!hasNonZeroRetries(region)) continue;
    return [
      `Fix: ${file} sets retries to something other than 0. The gate sets Playwright retries to 0 and a test file cannot raise that limit.`,
    ];
  }
  return [];
}

export function testManifestProblems(found: readonly string[], listed: readonly string[]): string[] {
  const problems: string[] = [];
  const foundSet = new Set(found);
  const listedSet = new Set(listed);
  for (const file of listed) {
    if (foundSet.has(file)) continue;
    problems.push(
      `Fix: ${file} is listed in ${manifestPath} but the test run does not include it. Restore the file or remove that line in the same change.`,
    );
  }
  for (const file of found) {
    if (listedSet.has(file)) continue;
    problems.push(
      `Fix: ${file} is part of the test run but missing from ${manifestPath}. Add it so deleting or renaming a test out of the glob fails the gate.`,
    );
  }
  return problems;
}

export function unrunTestProblems(root: string): string[] {
  const run = new Set([...nodeTestFiles(root), ...playwrightRunFiles(root)]);
  const problems: string[] = [];
  for (const file of teamTestFiles(root)) {
    if (run.has(file)) continue;
    problems.push(
      `Fix: ${file} is a test file the gate does not run. Move it into the node test tree or the Playwright test directory, or delete it.`,
    );
  }
  return problems;
}

export function repoTestManifestProblems(root: string): string[] {
  const found = nodeTestFiles(root);
  const path = join(root, manifestPath);
  if (!existsSync(path)) {
    return [
      `Fix: ${manifestPath} is missing. Add the list of test files the gate runs, so deleting or renaming a test out of the glob fails the gate.`,
    ];
  }
  const listed = readFileSync(path, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
  return testManifestProblems(found, listed);
}

function retryProblems(root: string): string[] {
  const files = [...nodeTestFiles(root), ...teamTestFiles(root), ...playwrightConfigFiles(root)];
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    if (seen.has(file)) continue;
    seen.add(file);
    problems.push(...configuredRetryProblems(readFileSync(join(root, file), "utf8"), file));
  }
  return problems;
}

export function runNodeTests(files: readonly string[]): { readonly status: number; readonly output: string } {
  if (files.length === 0) {
    return { status: 1, output: "Fix: the test runner found no test files.\n" };
  }
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--test", "--test-reporter", "tap", ...files],
    { encoding: "utf8", env: testEnv() },
  );
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  const problems: string[] = [];
  const skipped = Number(/^# skipped (\d+)$/m.exec(output)?.[1] ?? "0");
  if (skipped > 0 || /^ok .+ # SKIP$/m.test(output)) {
    problems.push(
      "Fix: a test was skipped. Remove test.skip, it.skip, and describe.skip. The gate does not allow a skipped test.",
    );
  }
  if (output.includes("'only' and 'runOnly' require the --test-only command-line option.")) {
    problems.push("Fix: remove test.only, it.only, and describe.only. The gate does not allow a focused test.");
  }
  const todo = Number(/^# todo (\d+)$/m.exec(output)?.[1] ?? "0");
  if (todo > 0 || /^ok .+ # TODO$/m.test(output)) {
    problems.push("Fix: a test is still a todo. Remove test.todo. The gate does not allow a todo test.");
  }
  const childStatus = result.status ?? 1;
  if (problems.length === 0) return { status: childStatus, output };
  return { status: childStatus === 0 ? 1 : childStatus, output: `${output}${problems.join("\n")}\n` };
}

if (isDirectRun(import.meta.url)) {
  const root = repoRoot(import.meta.url);
  const files = nodeTestFiles(root).map((file) => join(root, file));
  const problems = [...repoTestManifestProblems(root), ...retryProblems(root), ...unrunTestProblems(root)];
  const result = runNodeTests(files);
  if (problems.length > 0) process.stderr.write(`${problems.join("\n")}\n`);
  process.stdout.write(result.output);
  process.exit(problems.length > 0 ? 1 : result.status);
}

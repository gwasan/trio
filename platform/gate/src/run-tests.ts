import { globSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";

const testGlobs = ["apis/*/tests/*.test.ts", "screens/*/tests/*.test.ts", "platform/*/tests/*.test.ts"];
const specGlobs = ["screens/*/tests/*.spec.ts", "platform/*/tests/*.spec.ts"];
const manifestPath = "platform/gate/test-manifest.txt";
const retryConfigure = /describe\.configure\s*\([\s\S]*?\bretries\s*:/;

function testEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("NODE_TEST_")) delete env[key];
  }
  return env;
}

export function configuredRetryProblems(text: string, file: string): string[] {
  if (!retryConfigure.test(text)) return [];
  return [
    `Fix: ${file} sets retries through describe.configure. The gate sets Playwright retries to 0 and a test file cannot raise that limit.`,
  ];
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

export function repoTestManifestProblems(root: string): string[] {
  const found = globSync(testGlobs, { cwd: root }).sort();
  const listed = readFileSync(join(root, manifestPath), "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
  return testManifestProblems(found, listed);
}

function retryProblems(root: string): string[] {
  const files = [...globSync(testGlobs, { cwd: root }), ...globSync(specGlobs, { cwd: root })];
  const problems: string[] = [];
  for (const file of files) {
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
  const files = globSync(testGlobs, { cwd: root }).map((file) => join(root, file));
  const problems = [...repoTestManifestProblems(root), ...retryProblems(root)];
  const result = runNodeTests(files);
  if (problems.length > 0) process.stderr.write(`${problems.join("\n")}\n`);
  process.stdout.write(result.output);
  process.exit(problems.length > 0 ? 1 : result.status);
}

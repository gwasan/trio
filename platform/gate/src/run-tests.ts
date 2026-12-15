import { globSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";

const testGlobs = ["apis/*/tests/*.test.ts", "screens/*/tests/*.test.ts", "platform/*/tests/*.test.ts"];

function testEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("NODE_TEST_")) delete env[key];
  }
  return env;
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
  const childStatus = result.status ?? 1;
  if (problems.length === 0) return { status: childStatus, output };
  return { status: childStatus === 0 ? 1 : childStatus, output: `${output}${problems.join("\n")}\n` };
}

if (isDirectRun(import.meta.url)) {
  const root = repoRoot(import.meta.url);
  const files = globSync(testGlobs, { cwd: root }).map((file) => join(root, file));
  const result = runNodeTests(files);
  process.stdout.write(result.output);
  process.exit(result.status);
}

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { dynamicBypassProblems } from "../src/check-dynamic.ts";
import { gateStatus } from "../src/fail-on-skip-reporter.ts";
import { configuredRetryProblems, repoTestManifestProblems, runNodeTests, testManifestProblems } from "../src/run-tests.ts";
import { repoRoot } from "../src/repo-root.ts";

const root = repoRoot(import.meta.url);
const nodeFixtures = join(root, "platform/gate/fixtures/node-tests");

function readPlaywrightConfig(ci: boolean): { retries: number; forbidOnly: boolean; reporter: unknown } {
  const env = { ...process.env };
  if (ci) env.CI = "true";
  else delete env.CI;
  const href = pathToFileURL(join(root, "playwright.config.ts")).href;
  const result = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--input-type=module",
      "--eval",
      `const mod = await import(${JSON.stringify(href)});
       const config = mod.default;
       console.log(JSON.stringify({ retries: config.retries, forbidOnly: config.forbidOnly, reporter: config.reporter ?? null }));`,
    ],
    { cwd: root, encoding: "utf8", env },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return JSON.parse(result.stdout) as { retries: number; forbidOnly: boolean; reporter: unknown };
}

test("a skipped node test fails the gate", () => {
  const result = runNodeTests([join(nodeFixtures, "skipped/skipped.test.ts")]);
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /Fix:/);
  assert.match(result.output, /skipped/i);
});

test("a skipped node suite fails the gate", () => {
  const result = runNodeTests([join(nodeFixtures, "suite-skipped/suite.test.ts")]);
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /Fix:/);
  assert.match(result.output, /skipped/i);
});

test("test.only fails the gate even when it is the only test", () => {
  const result = runNodeTests([join(nodeFixtures, "only/only.test.ts")]);
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /Fix:/);
  assert.match(result.output, /only/i);
});

test("the test script uses the gate runner", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    scripts: { test: string; boundaries: string };
  };
  assert.match(pkg.scripts.test, /run-tests\.ts/);
  assert.match(pkg.scripts.boundaries, /check-dynamic\.ts/);
});

test("the test manifest matches the files the gate runs", () => {
  assert.deepEqual(repoTestManifestProblems(root), []);
});

test("playwright does not retry in CI", () => {
  const config = readPlaywrightConfig(true);
  assert.equal(config.retries, 0);
  assert.equal(config.forbidOnly, true);
  assert.match(JSON.stringify(config.reporter), /fail-on-skip-reporter/);
});

test("playwright forbids test.only when CI is unset", () => {
  const config = readPlaywrightConfig(false);
  assert.equal(config.forbidOnly, true);
  assert.equal(config.retries, 0);
});

test("playwright fails a skipped test", () => {
  assert.equal(gateStatus(1, "passed"), "failed");
  const result = spawnSync(
    "pnpm",
    ["exec", "playwright", "test", "-c", join(root, "platform/gate/fixtures/playwright/skipped/playwright.config.ts")],
    { cwd: root, encoding: "utf8" },
  );
  const output = `${result.stdout}\n${result.stderr}`;
  assert.notEqual(result.status, 0, output);
  assert.match(output, /Fix:/);
  assert.match(output, /skipped/i);
});

test("a todo test fails the gate", () => {
  const result = runNodeTests([join(nodeFixtures, "todo/todo.test.ts")]);
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /Fix:/);
  assert.match(result.output, /todo/i);
});

test("playwright fails a skip or fixme inside the test body", () => {
  const result = spawnSync(
    "pnpm",
    ["exec", "playwright", "test", "-c", join(root, "platform/gate/fixtures/playwright/body-skip/playwright.config.ts")],
    { cwd: root, encoding: "utf8" },
  );
  const output = `${result.stdout}\n${result.stderr}`;
  assert.notEqual(result.status, 0, output);
  assert.match(output, /Fix:/);
  assert.match(output, /2 Playwright/);
});

test("describe.configure cannot raise retries", () => {
  const file = join(nodeFixtures, "retries/retries.test.ts");
  const problems = configuredRetryProblems(readFileSync(file, "utf8"), file);
  assert.match(problems.join("\n"), /Fix:/);
  assert.match(problems.join("\n"), /retries/);
});

test("a test file that leaves the run is rejected", () => {
  const problems = testManifestProblems(
    ["apis/payments/tests/payments.test.ts"],
    ["apis/payments/tests/payments.test.ts", "apis/payments/tests/gone.test.ts"],
  );
  assert.match(problems.join("\n"), /gone\.test\.ts/);
  assert.match(problems.join("\n"), /Fix:/);
  const extra = testManifestProblems(
    ["apis/payments/tests/payments.test.ts", "apis/payments/tests/extra.test.ts"],
    ["apis/payments/tests/payments.test.ts"],
  );
  assert.match(extra.join("\n"), /extra\.test\.ts/);
});

test("getBuiltinModule, a computed import, and import.meta.resolve are rejected in a team folder", () => {
  const problems = dynamicBypassProblems(join(root, "platform/gate/fixtures/dynamic-bypass")).join("\n");
  assert.match(problems, /getBuiltinModule/);
  assert.match(problems, /import\.meta\.resolve/);
  assert.match(problems, /computed import/);
  assert.match(problems, /Fix:/);
});

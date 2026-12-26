import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { repoRoot } from "../src/repo-root.ts";
import { gateTestFiles } from "../src/run-tests.ts";
import { explainNodeTests, formatTestSelection, selectNodeTests } from "../src/select-tests.ts";

const root = repoRoot(import.meta.url);

const all = [
  "apps/catalog/api/tests/entry.test.ts",
  "apps/orders/api/tests/entry.test.ts",
  "apps/orders/web/tests/entry.test.ts",
  "apps/payments/api/tests/payments.test.ts",
  "apps/payments/web/tests/render.test.ts",
  "platform/gate/tests/scope.test.ts",
  "platform/portal/tests/server.test.ts",
];

test("a team diff runs platform tests and that team's tests", () => {
  assert.deepEqual(selectNodeTests(all, ["apps/payments/api/src/index.ts", "apps/payments/web/src/index.ts"]), [
    "apps/payments/api/tests/payments.test.ts",
    "apps/payments/web/tests/render.test.ts",
    "platform/gate/tests/scope.test.ts",
    "platform/portal/tests/server.test.ts",
  ]);
});

test("a spec for one team runs that team's tests", () => {
  assert.deepEqual(selectNodeTests(all, ["specs/orders/orders-20261216-01.md"]), [
    "apps/orders/api/tests/entry.test.ts",
    "apps/orders/web/tests/entry.test.ts",
    "platform/gate/tests/scope.test.ts",
    "platform/portal/tests/server.test.ts",
  ]);
});

test("a platform change runs every test", () => {
  assert.deepEqual(selectNodeTests(all, ["platform/portal/src/server.ts"]), all);
});

test("a config change runs every test", () => {
  assert.deepEqual(selectNodeTests(all, ["config/teams/payments/team.yaml"]), all);
  assert.deepEqual(selectNodeTests(all, ["config/base.yaml"]), all);
});

test("a deploy change runs every test", () => {
  assert.deepEqual(selectNodeTests(all, ["deploy/aws/check.sh"]), all);
});

test("a deploy-only diff of this repository runs every test", () => {
  const deploy = "deploy/aws/check.sh";
  assert.equal(existsSync(join(root, deploy)), true);
  const discovered = gateTestFiles(root).filter((file) => file.endsWith(".test.ts"));
  assert.ok(discovered.some((file) => file.startsWith("template/fixtures/demo/")));
  assert.deepEqual(selectNodeTests(discovered, [deploy]), discovered);
});

test("a change to the gate itself runs every test", () => {
  assert.deepEqual(selectNodeTests(all, [".github/workflows/gate.yml"]), all);
  assert.deepEqual(selectNodeTests(all, ["package.json"]), all);
  assert.deepEqual(selectNodeTests(all, ["platform/gate/src/run-tests.ts"]), all);
  assert.deepEqual(selectNodeTests(all, ["packages/cli/src/gate-steps.ts"]), all);
});

test("an empty diff runs every test", () => {
  assert.deepEqual(selectNodeTests(all, []), all);
});

test("a change outside a team and outside the gate runs platform tests only", () => {
  assert.deepEqual(selectNodeTests(all, ["README.md"]), [
    "platform/gate/tests/scope.test.ts",
    "platform/portal/tests/server.test.ts",
  ]);
});

test("a packages test file is always selected", () => {
  const tests = [...all, "packages/cli/tests/graphical-pack.test.ts"].sort();
  assert.deepEqual(selectNodeTests(tests, ["packages/cli/tests/graphical-pack.test.ts"]), tests);
  assert.deepEqual(selectNodeTests(tests, ["./packages/cli/tests/graphical-pack.test.ts"]), tests);
  assert.deepEqual(selectNodeTests(tests, ["packages\\cli\\tests\\graphical-pack.test.ts"]), tests);
});

test("a packages or scripts change runs every test", () => {
  const tests = [...all, "packages/cli/tests/graphical-pack.test.ts"].sort();
  assert.deepEqual(selectNodeTests(tests, ["packages/cli/src/cli.ts"]), tests);
  assert.deepEqual(selectNodeTests(tests, ["scripts/build-dist.js"]), tests);
  assert.deepEqual(selectNodeTests(tests, ["scripts/pack-release.ts"]), tests);
});

test("a build input change runs every test", () => {
  for (const file of [
    "migrations/001.ts",
    "spikes/runtime/src/scheduler.ts",
    "template/app/package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "tsconfig.json",
  ]) {
    assert.deepEqual(selectNodeTests(all, [file]), all, file);
  }
});

test("an added team test file is selected with that team", () => {
  const fresh = "apps/catalog/api/tests/fresh.test.ts";
  const tests = [...all, fresh].sort();
  const selected = selectNodeTests(tests, [fresh]);
  assert.equal(selected.includes(fresh), true);
  assert.equal(selected.includes("platform/gate/tests/scope.test.ts"), true);
  assert.equal(selected.includes("apps/orders/api/tests/entry.test.ts"), false);
});

test("a missing test path is not added to the run", () => {
  const selected = selectNodeTests(all, ["apps/payments/api/tests/removed.test.ts"]);
  assert.equal(selected.includes("apps/payments/api/tests/removed.test.ts"), false);
  assert.equal(selected.includes("apps/payments/api/tests/payments.test.ts"), true);
});

test("a readme change does not run a packages test", () => {
  const tests = [...all, "packages/cli/tests/graphical-pack.test.ts"].sort();
  const selected = selectNodeTests(tests, ["README.md"]);
  assert.equal(selected.includes("packages/cli/tests/graphical-pack.test.ts"), false);
  assert.equal(selected.includes("platform/gate/tests/scope.test.ts"), true);
});

test("the selection names how many test files run and why", () => {
  const tests = [...all, "packages/cli/tests/graphical-pack.test.ts"].sort();
  const packages = explainNodeTests(tests, ["packages/cli/tests/graphical-pack.test.ts"]);
  assert.deepEqual(packages.files, tests);
  assert.match(formatTestSelection(packages), new RegExp(`^selected ${tests.length} test files: a change under packages/`));
  const scripts = explainNodeTests(all, ["scripts/build-dist.js"]);
  assert.match(formatTestSelection(scripts), /^selected \d+ test files: a change under scripts\//);
  const team = explainNodeTests(all, ["apps/payments/api/src/index.ts"]);
  assert.equal(team.files.length, 4);
  assert.match(formatTestSelection(team), /^selected 4 test files: /);
  assert.match(team.reason, /payments/);
  const runner = readFileSync(join(root, "platform/gate/src/run-tests.ts"), "utf8");
  assert.match(runner, /formatTestSelection\(/);
});

test("the test runner selects from the diff", () => {
  const source = readFileSync(join(root, "platform/gate/src/run-tests.ts"), "utf8");
  assert.match(source, /explainNodeTests\(/);
  const workflow = readFileSync(join(root, ".github/workflows/gate.yml"), "utf8");
  const testsJob = /\n  tests:\n[\s\S]*?\n  checks:\n/.exec(workflow)?.[0] ?? "";
  const gate = /name: Gate\n(?:[ \t].+\n)*? {8}run: pnpm gate\n/.exec(testsJob)?.[0] ?? "";
  assert.match(gate, /BASE_SHA:/);
  assert.match(gate, /HEAD_SHA:/);
  assert.match(gate, /HEAD_REF:/);
  assert.match(workflow, /TRIO_TEST_SHARDS: "4"/);
  assert.match(workflow, /TRIO_PNPM_STORE: \$\{\{ runner\.temp \}\}\/trio-pnpm-shared-store/);
  assert.doesNotMatch(workflow, /github\.workspace.*pnpm-shared-store/);
  assert.match(workflow, /shard: \[1, 2, 3, 4\]/);
  assert.match(workflow, /needs: \[lint, tests, checks, browser, aws, helm, compose, tla, spike\]/);
  assert.match(workflow, /if: always\(\)/);
});

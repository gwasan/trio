import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { repoRoot } from "../src/repo-root.ts";
import { gateTestFiles } from "../src/run-tests.ts";
import { selectNodeTests } from "../src/select-tests.ts";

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

test("the test runner selects from the diff", () => {
  const source = readFileSync(join(root, "platform/gate/src/run-tests.ts"), "utf8");
  assert.match(source, /selectNodeTests\(/);
  const workflow = readFileSync(join(root, ".github/workflows/gate.yml"), "utf8");
  const gate = /name: Gate\n(?:[ \t].+\n)*? {8}run: pnpm gate\n/.exec(workflow)?.[0] ?? "";
  assert.match(gate, /BASE_SHA:/);
  assert.match(gate, /HEAD_SHA:/);
  assert.match(gate, /HEAD_REF:/);
});

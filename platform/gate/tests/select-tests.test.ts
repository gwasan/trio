import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { repoRoot } from "../src/repo-root.ts";
import { selectNodeTests } from "../src/select-tests.ts";

const root = repoRoot(import.meta.url);

const all = [
  "apis/catalog/tests/entry.test.ts",
  "apis/orders/tests/entry.test.ts",
  "apis/payments/tests/payments.test.ts",
  "platform/gate/tests/scope.test.ts",
  "platform/portal/tests/server.test.ts",
  "screens/orders/tests/entry.test.ts",
  "screens/payments/tests/render.test.ts",
];

test("a team diff runs platform tests and that team's tests", () => {
  assert.deepEqual(selectNodeTests(all, ["apis/payments/src/index.ts", "screens/payments/src/index.ts"]), [
    "apis/payments/tests/payments.test.ts",
    "platform/gate/tests/scope.test.ts",
    "platform/portal/tests/server.test.ts",
    "screens/payments/tests/render.test.ts",
  ]);
});

test("a spec for one team runs that team's tests", () => {
  assert.deepEqual(selectNodeTests(all, ["specs/orders/orders-20261216-01.md"]), [
    "apis/orders/tests/entry.test.ts",
    "platform/gate/tests/scope.test.ts",
    "platform/portal/tests/server.test.ts",
    "screens/orders/tests/entry.test.ts",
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

test("a change to the gate itself runs every test", () => {
  assert.deepEqual(selectNodeTests(all, [".github/workflows/gate.yml"]), all);
  assert.deepEqual(selectNodeTests(all, ["package.json"]), all);
  assert.deepEqual(selectNodeTests(all, ["platform/gate/src/run-tests.ts"]), all);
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
  const tests = /name: Tests\n(?:[ \t].+\n)*? {8}run: pnpm test\n/.exec(workflow)?.[0] ?? "";
  assert.match(tests, /BASE_SHA:/);
  assert.match(tests, /HEAD_SHA:/);
});

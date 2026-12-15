import assert from "node:assert/strict";
import { test } from "node:test";

import { engineerResult, testerResult } from "../src/a2a/stub-server.js";

const scope = { team: "payments", repository: "gwasan/trio" };
const sequence = { n: 0 };

function engineer(overrides: Record<string, unknown>) {
  return engineerResult(
    {
      taskFile: "specs/payments/payments-20261216-01-refund.md",
      repository: "gwasan/trio",
      team: "payments",
      identifier: "payments-20261216-01",
      ...overrides,
    },
    sequence,
    scope,
  );
}

test("the engineer refuses another team, a path escape, and a foreign repository", () => {
  const good = engineer({});
  assert.equal(good.branch, "work/payments/payments-20261216-01");
  assert.match(good.pullRequest, /^https:\/\/github\.com\/gwasan\/trio\/pull\/\d+$/);
  assert.match(good.commit, /^[0-9a-f]{12}$/);

  assert.throws(() => engineer({ team: "orders", taskFile: "specs/orders/orders-20261216-01.md", identifier: "orders-20261216-01" }), /team/);
  assert.throws(() => engineer({ taskFile: "specs/orders/secret.md" }), /team/);
  assert.throws(() => engineer({ taskFile: "../platform" }), /team/);
  assert.throws(() => engineer({ taskFile: "../../main" }), /team/);
  assert.throws(() => engineer({ taskFile: "apis/payments/../../platform/gate.ts" }), /team/);
  assert.throws(() => engineer({ repository: "other/repo" }), /repository/);
});

test("the tester refuses an empty commit", () => {
  const checks = [{ number: 1, says: "Refused", test: "apis/payments/tests/check-1.test.ts" }];
  const good = testerResult(
    { commit: "abc123def456", repository: "gwasan/trio", checks },
    "pass",
    () => "evidence/abc123def456.txt",
  );
  assert.equal(good.commit, "abc123def456");

  assert.throws(
    () => testerResult({ commit: "", repository: "gwasan/trio", checks }, "pass", () => "evidence/empty.txt"),
    /commit/,
  );
  assert.throws(
    () => testerResult({ commit: "   ", repository: "gwasan/trio", checks }, "fail", () => "evidence/blank.txt"),
    /commit/,
  );
});

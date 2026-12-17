import assert from "node:assert/strict";
import { test } from "node:test";

import { engineerResult, testerResult } from "../src/a2a/stub-server.js";

const scope = { team: "payments", repository: "gwasan/trio" };
const sequence = { n: 0 };

function engineer(overrides: Record<string, unknown>, teamScope = scope) {
  return engineerResult(
    {
      taskFile: "specs/payments/payments-20261216-01-refund.md",
      repository: "gwasan/trio",
      team: "payments",
      identifier: "payments-20261216-01",
      ...overrides,
    },
    sequence,
    teamScope,
  );
}

function message(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "";
}

test("the engineer accepts its own team folders and refuses every other scope", () => {
  const good = engineer({});
  assert.equal(good.branch, "work/payments/payments-20261216-01");
  assert.match(good.pullRequest, /^https:\/\/github\.com\/gwasan\/trio\/pull\/\d+$/);
  assert.match(good.commit, /^[0-9a-f]{12}$/);

  assert.equal(engineer({ taskFile: "apps/payments/api/src/refund.ts" }).branch, "work/payments/payments-20261216-01");
  assert.equal(engineer({ taskFile: "config/teams/payments/team.yaml" }).branch, "work/payments/payments-20261216-01");

  assert.equal(
    message(() =>
      engineer({
        team: "orders",
        taskFile: "specs/orders/orders-20261216-01.md",
        identifier: "orders-20261216-01",
      }),
    ),
    "Engineer team does not match its scope",
  );
  assert.equal(message(() => engineer({ taskFile: "specs/orders/secret.md" })), "Engineer path is outside the team folders");
  assert.equal(message(() => engineer({ taskFile: "../platform" })), "Engineer path contains a parent segment");
  assert.equal(message(() => engineer({ taskFile: "../../main" })), "Engineer path contains a parent segment");
  assert.equal(
    message(() => engineer({ taskFile: "apps/payments/api/../../platform/gate.ts" })),
    "Engineer path contains a parent segment",
  );
  assert.equal(message(() => engineer({ repository: "other/repo" })), "Engineer repository must be gwasan/trio");
  assert.equal(message(() => engineer({ taskFile: "/specs/payments/secret.md" })), "Engineer path is absolute");
  assert.equal(message(() => engineer({ taskFile: "specs/payments/a\\b.md" })), "Engineer path contains a backslash");
  assert.equal(message(() => engineer({ taskFile: "specs/payments//secret.md" })), "Engineer path contains an empty segment");
  assert.equal(message(() => engineer({ taskFile: "specs/payments/./secret.md" })), "Engineer path contains a dot segment");
  assert.equal(
    message(() =>
      engineer(
        { team: "Payments", taskFile: "specs/Payments/secret.md" },
        { team: "Payments", repository: "gwasan/trio" },
      ),
    ),
    "Engineer team is outside its scope",
  );
  assert.equal(message(() => engineer({ identifier: "../../main" })), "Engineer identifier is outside its scope");
  assert.equal(message(() => engineer({ identifier: "main" })), "Engineer identifier is reserved");
  assert.equal(
    message(() => engineer({}, { team: "payments", repository: "other/repo" })),
    "Engineer repository does not match its scope",
  );
});

test("the engineer allow-list is a slash-terminated prefix and includes the web package", () => {
  assert.equal(engineer({ taskFile: "apps/payments/web/refund.tsx" }).branch, "work/payments/payments-20261216-01");
  assert.equal(
    message(() => engineer({ taskFile: "notes/specs/payments/secret.md" })),
    "Engineer path is outside the team folders",
  );
  assert.equal(
    message(() => engineer({ taskFile: "specs/paymentsX/secret.md" })),
    "Engineer path is outside the team folders",
  );
});

test("the tester refuses an empty commit, a foreign repository, and missing checks", () => {
  const checks = [{ number: 1, says: "Refused", test: "apps/payments/api/tests/check-1.test.ts" }];
  const good = testerResult(
    { commit: "abc123def456", repository: "gwasan/trio", checks },
    "pass",
    () => "evidence/abc123def456.txt",
  );
  assert.equal(good.commit, "abc123def456");

  assert.equal(
    message(() => testerResult({ commit: "", repository: "gwasan/trio", checks }, "pass", () => "evidence/empty.txt")),
    "Tester requires a real non-empty commit",
  );
  assert.equal(
    message(() => testerResult({ commit: "   ", repository: "gwasan/trio", checks }, "fail", () => "evidence/blank.txt")),
    "Tester requires a real non-empty commit",
  );
  assert.equal(
    message(() => testerResult({ commit: "abc123def456", repository: "other/repo", checks }, "pass", () => "evidence/x.txt")),
    "Tester repository must be gwasan/trio",
  );
  assert.equal(
    message(() => testerResult({ commit: "abc123def456", repository: "gwasan/trio", checks: [] }, "pass", () => "evidence/x.txt")),
    "Tester task requires checks",
  );
});

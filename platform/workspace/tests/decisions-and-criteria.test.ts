import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { decisionRecordProblems } from "../../gate/src/check-decisions.ts";
import { typedCriteriaFromGoal, typedCriterionProblems } from "../src/typed-acceptance.ts";

test("a decision record missing a required section fails the section check", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-decisions-"));
  try {
    mkdirSync(join(root, "docs", "decisions"), { recursive: true });
    writeFileSync(join(root, "docs", "decisions", "0001-example.md"), "# Example\n\n## Status\n\nAccepted\n");
    const problems = decisionRecordProblems(root);
    assert.equal(problems.some((problem) => problem.includes("missing the Context section")), true, problems.join("\n"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the eight decision records pass the section check", () => {
  assert.deepEqual(decisionRecordProblems(join(import.meta.dirname, "../../..")), []);
});

const recordedGoal = "Build the product shell in this monorepo: the Next.js website needs a shared layout with navigation to Home, Check a contact, Scam alerts and Verify a message, a home page that explains the product and links to those three checks, and consistent styling that works at 390px and on desktop. The data service must provide a real health endpoint, and the home page must read and show that service status.";

test("a recorded plain-English goal becomes typed acceptance criteria", () => {
  const criteria = typedCriteriaFromGoal(recordedGoal);
  assert.equal(criteria.length >= 2, true);
  assert.deepEqual(typedCriterionProblems({ criteria }), []);
  assert.equal(criteria[0]?.id, "AC1");
  assert.equal(criteria[0]?.route.startsWith("/"), true);
  assert.deepEqual(criteria[0]?.viewports, [390, 1280]);
});

test("an incomplete criteria file is rejected", () => {
  const problems = typedCriterionProblems({ criteria: [{ id: "AC1", outcome: "Show the home page" }] });
  assert.equal(problems.some((problem) => problem.includes("missing given")), true, problems.join("\n"));
});

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

test("the section check fails when one of the eight decision records is missing", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-decisions-missing-"));
  try {
    mkdirSync(join(root, "docs", "decisions"), { recursive: true });
    writeFileSync(join(root, "docs", "decisions", "0001-example.md"), "# Example\n\n## Status\n\nAccepted\n\n## Date\n\n2027-01-01\n\n## Context\n\nC\n\n## Decision\n\nD\n\n## Evidence\n\nE\n\n## Consequences\n\nQ\n\n## Supersedes\n\nNone.\n");
    const problems = decisionRecordProblems(root);
    assert.equal(problems.some((problem) => problem.includes("0002")), true, problems.join("\n"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the operating method records that engine development may use cloud coding agents", () => {
  const text = readFileSync(join(import.meta.dirname, "../../../docs/decisions/0001-operating-method.md"), "utf8");
  assert.equal(text.includes("Engine development may use cloud coding agents; product building may not."), true);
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

test("the cloud-agent rule stands on its own line in the operating method, which links its sources", () => {
  const text = readFileSync(join(import.meta.dirname, "../../../docs/decisions/0001-operating-method.md"), "utf8");
  assert.equal(text.split("\n").includes("Engine development may use cloud coding agents; product building may not."), true);
  assert.match(text, /## Evidence[\s\S]*https:\/\/[\s\S]*## Consequences/);
});

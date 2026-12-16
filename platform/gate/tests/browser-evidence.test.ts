import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { browserEvidenceProblems, screenChecksIn, type EvidenceFile } from "../src/check-browser.ts";
import { repoRoot } from "../src/repo-root.ts";

const root = repoRoot(import.meta.url);
const head = "a".repeat(40);
const other = "b".repeat(40);
const check = { id: "AC1", spec: "specs/payments/payments-20261217-02.md" };

function passedReport(): unknown {
  return {
    suites: [
      {
        specs: [{ title: "AC1", tests: [{ results: [{ status: "passed" }] }] }],
        suites: [],
      },
    ],
  };
}

function files(sha: string): EvidenceFile[] {
  return [
    { path: `test-results/${sha}/AC1-${sha}.png`, bytes: 12 },
    { path: `test-results/${sha}/AC1-${sha}.zip`, bytes: 40 },
  ];
}

test("screen evidence for the head commit passes", () => {
  assert.deepEqual(
    browserEvidenceProblems({ head, checks: [check], report: passedReport(), files: files(head) }),
    [],
  );
});

test("a missing screenshot fails", () => {
  const problems = browserEvidenceProblems({
    head,
    checks: [check],
    report: passedReport(),
    files: [{ path: `test-results/${head}/AC1-${head}.zip`, bytes: 40 }],
  }).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /AC1 has no screenshot/);
  assert.doesNotMatch(problems, /no trace/);
  assert.doesNotMatch(problems, /no passing Playwright test/);
});

test("a missing trace fails", () => {
  const problems = browserEvidenceProblems({
    head,
    checks: [check],
    report: passedReport(),
    files: [{ path: `test-results/${head}/AC1-${head}.png`, bytes: 12 }],
  }).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /AC1 has no trace/);
  assert.doesNotMatch(problems, /no screenshot/);
});

test("a wrong SHA fails", () => {
  const problems = browserEvidenceProblems({
    head,
    checks: [check],
    report: passedReport(),
    files: files(other),
  }).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, new RegExp(`names commit ${other}, not ${head}`));
  assert.match(problems, /screenshot/);
  assert.match(problems, /trace/);
});

test("a missing test for a check id fails", () => {
  const problems = browserEvidenceProblems({
    head,
    checks: [check],
    report: {
      suites: [{ specs: [{ title: "AC1", tests: [{ results: [{ status: "failed" }] }] }], suites: [] }],
    },
    files: files(head),
  }).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /AC1 in specs\/payments\/payments-20261217-02\.md has no passing Playwright test/);
});

test("a fenced example is not a screen-facing check", () => {
  const text = "```markdown\n- { number: 1, says: \"shown\", screen: true }\n```\n";
  assert.deepEqual(screenChecksIn(text, "specs/payments/example.md").checks, []);
});

test("the payments spec marks AC1 screen-facing", () => {
  const spec = "specs/payments/payments-20261217-02.md";
  const parsed = screenChecksIn(readFileSync(join(root, spec), "utf8"), spec);
  assert.deepEqual(parsed.problems, []);
  assert.deepEqual(parsed.checks, [{ id: "AC1", spec }]);
});

test("playwright keeps screenshots and traces for the commit", () => {
  const config = readFileSync(join(root, "playwright.config.ts"), "utf8");
  assert.match(config, /screenshot:\s*"on"/);
  assert.match(config, /trace:\s*"on"/);
  assert.match(config, /test-results\/\$\{sha\}/);
  const workflow = readFileSync(join(root, ".github/workflows/gate.yml"), "utf8");
  assert.match(workflow, /contents:\s*read/);
  assert.match(workflow, /pull-requests:\s*read/);
  assert.doesNotMatch(workflow, /actions:\s*write/);
  assert.doesNotMatch(workflow, /contents:\s*write/);
  assert.match(workflow, /upload-artifact@v4/);
  assert.match(workflow, /path:\s*test-results\//);
});

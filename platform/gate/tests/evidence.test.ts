import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { duplicateSpecProblems, missingTeamTestProblems } from "../src/check-evidence.ts";
import { repoRoot } from "../src/repo-root.ts";

const root = repoRoot(import.meta.url);

function changed(name: string): string[] {
  return readFileSync(join(root, "platform/gate/fixtures/changed", name), "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

test("a team source change with no test fails the gate", () => {
  const problems = missingTeamTestProblems(changed("payments-src-no-test.txt")).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /apis\/payments\/src\/index\.ts/);
  assert.match(problems, /screens\/payments\/src\/index\.ts/);
  assert.match(problems, /payments/);
  assert.match(problems, /test/);
});

test("a team source change with a test for that team passes", () => {
  assert.deepEqual(missingTeamTestProblems(changed("payments-src-with-test.txt")), []);
});

test("team source under the runtime spike still needs a test", () => {
  const problems = missingTeamTestProblems(changed("spike-src-no-test.txt")).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /spikes\/runtime\/fixtures\/apis\/payments\/src\/index\.ts/);
  assert.match(problems, /spikes\/runtime\/fixtures\/screens\/payments\/src\/index\.ts/);
  assert.match(problems, /payments/);
});

test("duplicate specs under the runtime spike fail the gate", () => {
  const problems = duplicateSpecProblems(join(root, "platform/gate/fixtures/spike-duplicate-specs")).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /payments-20261217-01/);
  assert.match(problems, /spikes\/runtime\/specs\/payments\/payments-20261217-01-old-name\.md/);
  assert.match(problems, /spikes\/runtime\/specs\/payments\/payments-20261217-01-new-name\.md/);
});

test("two specs with the same work item id fail the gate", () => {
  const problems = duplicateSpecProblems(join(root, "platform/gate/fixtures/duplicate-specs")).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /payments-20261217-01/);
  assert.match(problems, /payments-20261217-01-old-name\.md/);
  assert.match(problems, /payments-20261217-01-new-name\.md/);
});

test("the repository has no duplicate work item ids", () => {
  assert.deepEqual(duplicateSpecProblems(root), []);
});

test("the platform model is not a work-item spec", () => {
  const spec = readFileSync(join(root, "specs/platform/2026-12-16-prototype-design.md"), "utf8");
  assert.match(spec, /`specs\/<team>\/<identifier>\.md`/);
  assert.doesNotMatch(spec, /<identifier>-<name>\.md/);
  assert.match(spec, /specs\/platform\/model\/WorkItem\.tla/);
  readFileSync(join(root, "specs/platform/model/WorkItem.tla"), "utf8");
  readFileSync(join(root, "specs/platform/model/WorkItem.cfg"), "utf8");
  assert.deepEqual(duplicateSpecProblems(join(root, "platform/gate/fixtures/model-not-a-spec")), []);
});

test("the engineer brief requires a test when team source changes", () => {
  const brief = readFileSync(join(root, "platform/agent-runtime/briefs/engineer.md"), "utf8");
  assert.match(brief, /apis\/<team>\/src/);
  assert.match(brief, /screens\/<team>\/src/);
  assert.match(brief, /add or change a test/);
  assert.match(brief, /fails the gate/);
});

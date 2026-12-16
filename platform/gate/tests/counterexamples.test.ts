import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { bugCases } from "../src/bug-properties.ts";
import { counterexampleGaps } from "../src/check-counterexamples.ts";
import { repoRoot } from "../src/repo-root.ts";

const root = repoRoot(import.meta.url);

test("every counterexample in the invariants doc has a locked known-counterexample test", () => {
  const invariants = readFileSync(join(root, "docs/invariants.md"), "utf8");
  const tests = readFileSync(join(root, "platform/gate/tests/property-locks.ts"), "utf8");
  assert.deepEqual(counterexampleGaps(invariants, tests, bugCases), []);
});

test("a counterexample row with no property name is rejected", () => {
  const gaps = counterexampleGaps(
    "| Spend never decreases | COUNTEREXAMPLE FOUND | main has no meter. |\n",
    "",
    [],
  );
  assert.equal(gaps.length, 1);
  assert.match(gaps[0] ?? "", /Spend never decreases/);
  assert.match(gaps[0] ?? "", /no locked property test/);
});

test("a counterexample row naming a fixed-bug property is rejected", () => {
  const fixed = bugCases.find((bug) => !bug.known);
  assert.ok(fixed);
  const gaps = counterexampleGaps(
    `| Retries stay bounded | COUNTEREXAMPLE FOUND | \`${fixed.name}\` |`,
    `"${fixed.name}": "[3]"`,
    bugCases,
  );
  assert.equal(gaps.length, 1);
  assert.match(gaps[0] ?? "", /known-counterexample/);
  assert.match(gaps[0] ?? "", /already holds/);
});

import assert from "node:assert/strict";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { bugCases, spendOutcome, withSpendMeter } from "../src/bug-properties.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";
import { repoRoot } from "../src/repo-root.ts";
import { counterexamples } from "./property-locks.ts";

const root = repoRoot(import.meta.url);
const spend = bugCases.find((bug) => bug.name === "bug: PR15 spend never decreases");

test("the spend property holds for the meter and for pull request 15's fixture", () => {
  assert.ok(spend);
  const locked = counterexamples["bug: PR15 spend never decreases"];
  assert.equal(spend.run(), locked);
  const dir = createTempDir("trio-spend-copy-");
  const copied = join(dir, "spend.ts");
  try {
    copyFileSync(join(root, "platform/gate/fixtures/pr15-spend-meter/spend.ts.txt"), copied);
    assert.equal(withSpendMeter(copied, () => spend.run()), locked);
  } finally {
    deleteTempDir(dir);
  }
});

test("a present meter that does not charge is not the missing outcome", () => {
  assert.ok(spend);
  const dir = createTempDir("trio-spend-broken-");
  const copied = join(dir, "spend.ts");
  try {
    copyFileSync(join(root, "platform/gate/fixtures/pr15-spend-meter/broken-spend.ts.txt"), copied);
    withSpendMeter(copied, () => {
      assert.equal(spendOutcome(1, 1), "broken");
      assert.throws(() => spend.run(), /Property failed/);
    });
  } finally {
    deleteTempDir(dir);
  }
});

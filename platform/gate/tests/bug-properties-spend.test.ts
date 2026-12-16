import assert from "node:assert/strict";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { bugCases, withSpendMeter } from "../src/bug-properties.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";
import { repoRoot } from "../src/repo-root.ts";

const root = repoRoot(import.meta.url);
const spend = bugCases.find((bug) => bug.name === "bug: PR15 spend never decreases");

test("copying pull request 15's spend meter makes the known property fail naming pull request 15", () => {
  assert.ok(spend);
  const dir = createTempDir("trio-spend-copy-");
  const copied = join(dir, "spend.ts");
  try {
    copyFileSync(join(root, "platform/gate/fixtures/pr15-spend-meter/spend.ts.txt"), copied);
    assert.throws(
      () => withSpendMeter(copied, () => spend.run()),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /held for every generated input/);
        assert.match(error.message, /https:\/\/github.com\/gwasan\/trio\/pull\/15/);
        return true;
      },
    );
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
    assert.throws(
      () => withSpendMeter(copied, () => spend.run()),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /present but a charge failed/);
        assert.doesNotMatch(error.message, /"outcome":"missing"/);
        return true;
      },
    );
  } finally {
    deleteTempDir(dir);
  }
});

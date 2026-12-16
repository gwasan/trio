import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { forbiddenClaimProblems } from "../src/check-claims.ts";
import { repoRoot } from "../src/repo-root.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";

test("the repository does not claim the removed memory product", () => {
  assert.deepEqual(forbiddenClaimProblems(repoRoot(import.meta.url)), []);
});

test("a planted memory-product claim fails the gate check", () => {
  const dir = createTempDir("trio-claim-");
  try {
    mkdirSync(join(dir, "specs"));
    const word = ["Me", "m0"].join("");
    writeFileSync(join(dir, "specs/note.md"), `Memory is ${word}.\n`);
    const problems = forbiddenClaimProblems(dir);
    assert.equal(problems.length, 1);
    assert.match(problems[0] ?? "", /specs\/note.md/);
  } finally {
    deleteTempDir(dir);
  }
});

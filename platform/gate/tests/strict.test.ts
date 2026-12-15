import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import { checkStrict, inspectTsconfig, suppressionProblems } from "../src/check-strict.ts";
import { repoRoot } from "../src/repo-root.ts";

const root = repoRoot(import.meta.url);

test("the repository keeps the platform strict settings", () => {
  assert.deepEqual(checkStrict(root), []);
});

test("a team tsconfig that turns strict off fails and names the fix", () => {
  const file = join(root, "platform/gate/fixtures/strict/loose/tsconfig.json");
  const problems = inspectTsconfig(root, file);
  const message = problems.map((problem) => problem.message).join("\n");
  assert.match(message, /compilerOptions\.strict/);
  assert.match(message, /noUncheckedIndexedAccess/);
  assert.match(message, /Fix: delete compilerOptions\.strict/);
});

test("a team file that suppresses TypeScript fails and names the fix", () => {
  const problems = suppressionProblems(join(root, "platform/gate/fixtures/strict/nocheck"));
  assert.match(problems.map((problem) => problem.message).join("\n"), /Fix: remove the TypeScript suppression/);
});

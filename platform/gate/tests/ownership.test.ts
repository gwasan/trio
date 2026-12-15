import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { checkOwnership } from "../src/check-ownership.ts";
import { repoRoot } from "../src/repo-root.ts";
import { REQUIRED_TEAMS } from "../src/teams.ts";

const root = repoRoot(import.meta.url);

test("CODEOWNERS matches the approved teams and the placeholder owner", () => {
  assert.deepEqual(checkOwnership(root), []);
});

test("the portal lists the same teams in the same order", () => {
  const source = readFileSync(join(root, "platform/portal/src/teams.ts"), "utf8");
  const match = source.match(/TEAMS = \[([^\]]+)\]/);
  const listed = match?.[1]?.match(/"([^"]+)"/g)?.map((token) => token.slice(1, -1));
  assert.deepEqual(listed, [...REQUIRED_TEAMS]);
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { repoRoot } from "../../gate/src/repo-root.ts";

test("container-proof mock Dockerfile switches to a non-root USER", () => {
  const script = readFileSync(join(repoRoot(import.meta.url), "scripts/container-proof.sh"), "utf8");
  const block = /path: "Dockerfile",\s*content: "([^"]+)"/.exec(script)?.[1] ?? "";
  assert.match(block, /USER (?!root|0\b)\S+/);
  assert.match(block, /HEALTHCHECK/);
});

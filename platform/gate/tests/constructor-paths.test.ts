import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { repoRoot } from "../src/repo-root.ts";
import { teamSourceFindings } from "../src/team-source.ts";

const fixtures = join(repoRoot(import.meta.url), "platform/gate/fixtures/constructor-paths");

function findings(name: string): string[] {
  const text = readFileSync(join(fixtures, name), "utf8");
  return teamSourceFindings(text, `apps/orders/api/src/${name}`, []);
}

test("a destructured constructor binding is caught", () => {
  const text = readFileSync(join(fixtures, "destructure.ts"), "utf8");
  assert.equal(text.includes("["), false);
  assert.ok(findings("destructure.ts").includes("constructor"));
});

test("a reassigned let constructor key is caught", () => {
  const text = readFileSync(join(fixtures, "reassigned-let.ts"), "utf8");
  assert.equal(text.includes("const {"), false);
  assert.ok(findings("reassigned-let.ts").includes("constructor"));
});

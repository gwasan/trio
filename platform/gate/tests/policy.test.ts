import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { repoRoot } from "../src/repo-root.ts";

const root = repoRoot(import.meta.url);

test("policy mapping file paths exist", () => {
  const doc = readFileSync(join(root, "specs/platform/policy.md"), "utf8");
  const paths = [...doc.matchAll(/`([^`]+)`/g)]
    .map((match) => match[1] ?? "")
    .filter((path) => path.includes("/") || path === "CODEOWNERS" || path === "README.md");
  assert.ok(paths.length >= 5, doc);
  for (const path of paths) {
    assert.equal(existsSync(join(root, path)), true, path);
  }
  assert.match(doc, /policy information point/i);
  assert.match(doc, /acceptance checks/i);
  assert.match(doc, /policy decision point/i);
  assert.match(doc, /policy rules/i);
  assert.match(doc, /policy administration point/i);
  assert.match(doc, /policy enforcement point/i);
  assert.match(doc, /builder agent/i);
  assert.match(doc, /branch protection/i);
  assert.match(doc, /`gate`/);
  assert.match(doc, /`tester`/);
  const owners = readFileSync(join(root, "CODEOWNERS"), "utf8");
  assert.match(owners, /\/\.github\//);
});

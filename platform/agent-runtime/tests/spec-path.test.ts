import assert from "node:assert/strict";
import { readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { specRelativePath, writeSpec } from "../src/spec-file.ts";
import { createTempDir, deleteTempDir } from "../../gate/src/temp-dir.ts";

test("the spec path uses the work item id and ignores the slug", () => {
  const oldName = specRelativePath({
    team: "payments",
    identifier: "payments-20261217-01",
    name: "show-the-fare",
  });
  const newName = specRelativePath({
    team: "payments",
    identifier: "payments-20261217-01",
    name: "show-the-seeded-fare",
  });
  assert.equal(oldName, "specs/payments/payments-20261217-01.md");
  assert.equal(newName, oldName);
});

test("rewriting a spec after a slug change leaves one file", () => {
  const dir = createTempDir("trio-spec-");
  try {
    const identifier = "payments-20261217-01";
    mkdirSync(join(dir, "specs/payments"), { recursive: true });
    writeFileSync(
      join(dir, "specs/payments", `${identifier}-show-the-fare.md`),
      `---\nidentifier: ${identifier}\nteam: payments\n---\nWhy: show the fare\n`,
    );
    writeSpec(dir, {
      team: "payments",
      identifier,
      name: "show-the-seeded-fare",
      body: `---\nidentifier: ${identifier}\nteam: payments\n---\nWhy: show the seeded fare\n`,
    });
    assert.deepEqual(readdirSync(join(dir, "specs/payments")).sort(), [`${identifier}.md`]);
  } finally {
    deleteTempDir(dir);
  }
});

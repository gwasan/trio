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

test("writing a spec removes a same-id copy in every team folder", () => {
  const dir = createTempDir("trio-spec-teams-");
  try {
    const identifier = "payments-20261217-04";
    const body = `---\nidentifier: ${identifier}\nteam: payments\n---\nWhy: show the fare\n`;
    mkdirSync(join(dir, "specs/orders"), { recursive: true });
    mkdirSync(join(dir, "specs/catalog"), { recursive: true });
    mkdirSync(join(dir, "specs/support"), { recursive: true });
    writeFileSync(join(dir, "specs/orders", `${identifier}.md`), body);
    writeFileSync(join(dir, "specs/catalog", `${identifier}-old.MD`), body);
    writeFileSync(
      join(dir, "specs/support", "other.md"),
      "---\nidentifier: support-20261217-01\nteam: support\n---\nWhy: keep this\n",
    );
    writeSpec(dir, { team: "payments", identifier, body });
    assert.deepEqual(readdirSync(join(dir, "specs/payments")).sort(), [`${identifier}.md`]);
    assert.deepEqual(readdirSync(join(dir, "specs/orders")), []);
    assert.deepEqual(readdirSync(join(dir, "specs/catalog")), []);
    assert.deepEqual(readdirSync(join(dir, "specs/support")), ["other.md"]);
  } finally {
    deleteTempDir(dir);
  }
});

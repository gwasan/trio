import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { DEFAULT_BOTS } from "../src/bots.ts";
import { runEngineer } from "../src/delivery.ts";
import { acceptanceCriteria } from "../src/intent.ts";

test("feature plans require a local run, automated tests, Inverse Pyramid, and a Dockerfile", () => {
  const criteria = acceptanceCriteria("Add a receipt note").join("\n");
  assert.match(criteria, /locally runnable/i);
  assert.match(criteria, /automated tests/i);
  assert.match(criteria, /Inverse Pyramid/);
  assert.match(criteria, /Dockerfile/);
  const engineer = DEFAULT_BOTS.find((bot) => bot.id === "engineer");
  const qa = DEFAULT_BOTS.find((bot) => bot.id === "quality-assurance");
  assert.ok(engineer !== undefined && qa !== undefined);
  assert.match(engineer.skills, /Dockerfile/);
  assert.match(engineer.skills, /automated tests/);
  assert.match(qa.skills, /locally runnable|Dockerfile|automated tests/);
});

test("engineer delivery fails a target checkout that has no Dockerfile or tests", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-delivery-standards-"));
  try {
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, "README.md"), "product\n");
    const missing = runEngineer({
      team: "lookup",
      title: "Add a receipt note",
      repos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      targetRoot: root,
    });
    assert.equal(missing.checks.some((check) => check.name === "dockerfile" && check.ok === false), true);
    assert.equal(missing.checks.some((check) => check.name === "tests" && check.ok === false), true);
    writeFileSync(join(root, "Dockerfile"), "FROM scratch\n");
    mkdirSync(join(root, "tests"));
    writeFileSync(join(root, "tests/app.test.ts"), "export {};\n");
    writeFileSync(join(root, "package.json"), `${JSON.stringify({ scripts: { test: "node --test", start: "node src/index.ts" } }, null, 2)}\n`);
    const present = runEngineer({
      team: "lookup",
      title: "Add a receipt note",
      repos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      targetRoot: root,
    });
    assert.equal(present.checks.some((check) => check.name === "dockerfile" && check.ok === true), true);
    assert.equal(present.checks.some((check) => check.name === "tests" && check.ok === true), true);
    assert.equal(present.checks.some((check) => check.name === "local-run" && check.ok === true), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

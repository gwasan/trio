import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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

test("engineer delivery fails a target checkout that has no Dockerfile or tests", async () => {
  const root = mkdtempSync(join(tmpdir(), "trio-delivery-standards-"));
  try {
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, "README.md"), "product\n");
    const missing = await runEngineer({
      team: "lookup",
      title: "Add a receipt note",
      repos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      teamDir: root,
      targetRoot: root,
    });
    assert.equal(missing.checks.some((check) => check.name === "dockerfile" && check.ok === false), true);
    assert.equal(missing.checks.some((check) => check.name === "tests" && check.ok === false), true);
    writeFileSync(join(root, "Dockerfile"), "FROM scratch\nUSER 65534\nHEALTHCHECK CMD true\nCMD [\"true\"]\n");
    mkdirSync(join(root, "tests"));
    writeFileSync(join(root, "tests/app.test.ts"), "export {};\n");
    writeFileSync(join(root, "package.json"), `${JSON.stringify({ scripts: { test: "node --test", start: "node src/index.ts" } }, null, 2)}\n`);
    const present = await runEngineer({
      team: "lookup",
      title: "Add a receipt note",
      repos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      teamDir: root,
      targetRoot: root,
    });
    assert.equal(present.checks.some((check) => check.name === "dockerfile" && check.ok === true), true);
    assert.equal(present.checks.some((check) => check.name === "tests" && check.ok === true), true);
    assert.equal(present.checks.some((check) => check.name === "local-run" && check.ok === true), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("engineer delivery accepts a root test.js as automated tests", async () => {
  const root = mkdtempSync(join(tmpdir(), "trio-delivery-testjs-"));
  try {
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, "README.md"), "product\n");
    writeFileSync(join(root, "Dockerfile"), "FROM scratch\nUSER 65534\nHEALTHCHECK CMD true\nCMD [\"true\"]\n");
    writeFileSync(join(root, "test.js"), "console.log('ok');\n");
    writeFileSync(join(root, "package.json"), `${JSON.stringify({ scripts: { test: "node test.js", start: "node server.js" } }, null, 2)}\n`);
    const present = await runEngineer({
      team: "lookup",
      title: "Add a receipt note",
      repos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      teamDir: root,
      targetRoot: root,
    });
    assert.equal(present.checks.some((check) => check.name === "tests" && check.ok === true), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("engineer delivery keeps a Trio team app and workspace checkout mergeable", async () => {
  const teamApp = mkdtempSync(join(tmpdir(), "trio-team-app-"));
  const workspace = mkdtempSync(join(tmpdir(), "trio-workspace-"));
  try {
    spawnSync("git", ["init"], { cwd: teamApp });
    mkdirSync(join(teamApp, "api/tests"), { recursive: true });
    mkdirSync(join(teamApp, "web"), { recursive: true });
    writeFileSync(join(teamApp, "api/package.json"), `${JSON.stringify({ name: "@app/payments-api" }, null, 2)}\n`);
    writeFileSync(join(teamApp, "web/package.json"), `${JSON.stringify({ name: "@app/payments-web" }, null, 2)}\n`);
    writeFileSync(join(teamApp, "api/tests/entry.test.ts"), "export {};\n");
    const local = await runEngineer({
      team: "payments",
      title: "Add a receipt note",
      repos: [{ name: "payments", repo: "example/payments", defaultBranch: "main" }],
      teamDir: teamApp,
      targetRoot: teamApp,
    });
    assert.equal(local.checks.every((check) => check.ok), true);

    spawnSync("git", ["init"], { cwd: workspace });
    writeFileSync(join(workspace, "trio.config.yaml"), "app: demo\n");
    const hosted = await runEngineer({
      team: "payments",
      title: "Add a receipt note",
      repos: [{ name: "payments", repo: "example/payments", defaultBranch: "main" }],
      teamDir: workspace,
      targetRoot: workspace,
    });
    assert.equal(hosted.checks.every((check) => check.ok), true);
  } finally {
    rmSync(teamApp, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  }
});

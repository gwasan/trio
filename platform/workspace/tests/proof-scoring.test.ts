import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { captureDeliveryProof } from "../src/delivery-proof.ts";
import type { TargetRepo } from "../src/schema.ts";

const repo: TargetRepo = { name: "web", repo: "example/web", defaultBranch: "main", role: "frontend" };

function git(dir: string, args: string[]): string {
  const result = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return String(result.stdout ?? "").trim();
}

function writeApp(checkout: string, heading: string): void {
  writeFileSync(join(checkout, "package.json"), JSON.stringify({ name: "web", private: true, type: "module", scripts: { start: "node server.mjs" } }));
  writeFileSync(join(checkout, "server.mjs"), [
    "import { createServer } from 'node:http';",
    "createServer((_req, res) => {",
    "  res.writeHead(200, { 'content-type': 'text/html' });",
    "  res.end('<!doctype html><html><body><h1>" + heading + "</h1><p id=\"status\">Saved</p></body></html>');",
    "}).listen(Number(process.env.PORT ?? 3000), '127.0.0.1');",
    "",
  ].join("\n"));
}

function product(options: { baseHeading: string; headHeading: string; existingPasses: boolean; journeyPasses: boolean; journeyTitle?: string; parentBuildFails?: boolean }): { teamDir: string; commit: string } {
  const teamDir = mkdtempSync(join(tmpdir(), "trio-scoring-"));
  const checkout = join(teamDir, "checkout", "example__web");
  mkdirSync(join(checkout, "tests"), { recursive: true });
  writeApp(checkout, options.baseHeading);
  if (options.parentBuildFails === true) {
    writeFileSync(join(checkout, "package.json"), JSON.stringify({ name: "web", private: true, type: "module", scripts: { start: "node server.mjs", build: "node -e \"process.exit(1)\"" } }));
  }
  writeFileSync(join(checkout, "playwright.config.mjs"), "export default {}\n");
  writeFileSync(join(checkout, "tests", "existing.spec.ts"), [
    "import { expect, test } from '@playwright/test';",
    "test('existing page keeps its saved status', async ({ page }) => {",
    "  await page.goto('/');",
    "  await expect(page.locator('#status')).toHaveText('" + (options.existingPasses ? "Saved" : "Missing") + "');",
    "});",
    "",
  ].join("\n"));
  git(checkout, ["init", "-q", "-b", "main"]);
  git(checkout, ["config", "user.email", "proof@example.com"]);
  git(checkout, ["config", "user.name", "Proof"]);
  git(checkout, ["add", "."]);
  git(checkout, ["commit", "-q", "-m", "base"]);
  writeApp(checkout, options.headHeading);
  if (options.parentBuildFails === true) {
    writeFileSync(join(checkout, "package.json"), JSON.stringify({ name: "web", private: true, type: "module", scripts: { start: "node server.mjs", build: "node -e \"process.exit(0)\"" } }));
  }
  writeFileSync(join(checkout, "tests", "journey.spec.ts"), [
    "import { expect, test } from '@playwright/test';",
    "test('" + (options.journeyTitle ?? "home page shows Ready") + "', { tag: '@AC1' }, async ({ page }) => {",
    "  await page.goto('/');",
    "  await expect(page.getByRole('heading', { name: '" + (options.journeyPasses ? "Ready" : "Broken") + "' })).toBeVisible();",
    "});",
    "",
  ].join("\n"));
  git(checkout, ["add", "."]);
  git(checkout, ["commit", "-q", "-m", "delivery"]);
  return { teamDir, commit: git(checkout, ["rev-parse", "HEAD"]) };
}

test("proof fails when the new acceptance journey fails even if existing tests pass", async () => {
  const built = product({ baseHeading: "Old", headHeading: "Ready", existingPasses: true, journeyPasses: false });
  try {
    const result = await captureDeliveryProof({ teamDir: built.teamDir, commit: built.commit, criteria: ["AC1"], repos: [repo] });
    assert.equal(result.ok, false, result.detail);
    assert.equal(result.manifest?.scoring?.failToPass.ok, false, JSON.stringify(result.manifest?.scoring));
    assert.equal(result.manifest?.scoring?.passToPass.ok, true, JSON.stringify(result.manifest?.scoring));
    assert.match(result.detail, /did not pass/);
  } finally {
    rmSync(built.teamDir, { recursive: true, force: true });
  }
});

test("proof fails when an existing test fails even if the new acceptance journey passes", async () => {
  const built = product({ baseHeading: "Old", headHeading: "Ready", existingPasses: false, journeyPasses: true });
  try {
    const result = await captureDeliveryProof({ teamDir: built.teamDir, commit: built.commit, criteria: ["AC1"], repos: [repo] });
    assert.equal(result.ok, false, result.detail);
    assert.equal(result.manifest?.scoring?.failToPass.ok, true, JSON.stringify(result.manifest?.scoring));
    assert.equal(result.manifest?.scoring?.passToPass.ok, false, JSON.stringify(result.manifest?.scoring));
    assert.match(result.detail, /pass-to-pass: an existing test did not pass/);
  } finally {
    rmSync(built.teamDir, { recursive: true, force: true });
  }
});

test("proof rejects a new journey that already passes on the parent commit", async () => {
  const built = product({ baseHeading: "Ready", headHeading: "Ready", existingPasses: true, journeyPasses: true });
  try {
    const result = await captureDeliveryProof({ teamDir: built.teamDir, commit: built.commit, criteria: ["AC1"], repos: [repo] });
    assert.equal(result.ok, false, result.detail);
    assert.equal(result.manifest?.scoring?.failToPass.ok, false, JSON.stringify(result.manifest?.scoring));
    assert.match(result.detail, /already passed on the parent commit: AC1/);
  } finally {
    rmSync(built.teamDir, { recursive: true, force: true });
  }
});

test("proof passes when the new journey fails on parent, passes on head, and existing tests still pass", async () => {
  const built = product({ baseHeading: "Old", headHeading: "Ready", existingPasses: true, journeyPasses: true });
  try {
    const result = await captureDeliveryProof({ teamDir: built.teamDir, commit: built.commit, criteria: ["AC1"], repos: [repo] });
    assert.equal(result.ok, true, result.detail);
    assert.equal(result.manifest?.scoring?.failToPass.ok, true);
    assert.equal(result.manifest?.scoring?.passToPass.ok, true);
  } finally {
    rmSync(built.teamDir, { recursive: true, force: true });
  }
});

test("proof rejects a journey that already passes on the parent commit when its title has regular expression characters", async () => {
  const built = product({ baseHeading: "Ready", headHeading: "Ready", existingPasses: true, journeyPasses: true, journeyTitle: "home page shows Ready (saved) [v1.0]?" });
  try {
    const result = await captureDeliveryProof({ teamDir: built.teamDir, commit: built.commit, criteria: ["AC1"], repos: [repo] });
    assert.equal(result.manifest?.shots[0]?.passed, true, result.detail);
    assert.equal(result.ok, false, result.detail);
    assert.equal(result.manifest?.scoring?.failToPass.ok, false, JSON.stringify(result.manifest?.scoring));
    assert.match(result.detail, /already passed on the parent commit: AC1/);
  } finally {
    rmSync(built.teamDir, { recursive: true, force: true });
  }
});

test("proof scores the parent commit when the web build rejects a node_modules symlink that points outside the worktree", async () => {
  const teamDir = mkdtempSync(join(tmpdir(), "trio-scoring-symlink-"));
  const checkout = join(teamDir, "checkout", "example__web");
  mkdirSync(join(checkout, "apps", "shop-web"), { recursive: true });
  mkdirSync(join(checkout, "tests"), { recursive: true });
  writeFileSync(join(checkout, "package.json"), JSON.stringify({
    name: "shop",
    private: true,
    type: "module",
    dependencies: { "left-pad": "1.3.0" },
    scripts: { start: "node server.mjs", build: "node build.mjs" },
  }));
  writeFileSync(join(checkout, "apps", "shop-web", "package.json"), JSON.stringify({
    name: "shop-web",
    private: true,
    dependencies: { "left-pad": "1.3.0" },
  }));
  writeFileSync(join(checkout, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n");
  writeFileSync(join(checkout, ".gitignore"), "node_modules\n");
  writeFileSync(join(checkout, "build.mjs"), [
    "import { lstatSync, realpathSync } from 'node:fs';",
    "import { createRequire } from 'node:module';",
    "import { resolve } from 'node:path';",
    "const root = realpathSync('.');",
    "for (const rel of ['node_modules', 'apps/shop-web/node_modules']) {",
    "  const modules = resolve(rel);",
    "  if (!lstatSync(modules).isSymbolicLink()) continue;",
    "  const target = realpathSync(modules);",
    "  if (target !== root && !target.startsWith(root + '/')) {",
    "    console.error('Symlink ' + rel + ' is invalid, it points out of the filesystem root');",
    "    process.exit(1);",
    "  }",
    "}",
    "createRequire(resolve('package.json'))('left-pad');",
    "",
  ].join("\n"));
  const writeServer = (heading: string) => {
    writeFileSync(join(checkout, "server.mjs"), [
      "import { createServer } from 'node:http';",
      "createServer((_req, res) => {",
      "  res.writeHead(200, { 'content-type': 'text/html' });",
      "  res.end('<!doctype html><html><body><h1>" + heading + "</h1><p id=\"status\">Saved</p></body></html>');",
      "}).listen(Number(process.env.PORT ?? 3000), '127.0.0.1');",
      "",
    ].join("\n"));
  };
  writeServer("Old");
  writeFileSync(join(checkout, "playwright.config.mjs"), "export default {}\n");
  writeFileSync(join(checkout, "tests", "existing.spec.ts"), [
    "import { expect, test } from '@playwright/test';",
    "test('existing page keeps its saved status', async ({ page }) => {",
    "  await page.goto('/');",
    "  await expect(page.locator('#status')).toHaveText('Saved');",
    "});",
    "",
  ].join("\n"));
  git(checkout, ["init", "-q", "-b", "main"]);
  git(checkout, ["config", "user.email", "proof@example.com"]);
  git(checkout, ["config", "user.name", "Proof"]);
  const installed = spawnSync("pnpm", ["install"], { cwd: checkout, encoding: "utf8" });
  assert.equal(installed.status, 0, installed.stderr);
  git(checkout, ["add", "."]);
  git(checkout, ["commit", "-q", "-m", "base"]);
  writeServer("Ready");
  writeFileSync(join(checkout, "tests", "journey.spec.ts"), [
    "import { expect, test } from '@playwright/test';",
    "test('home page shows Ready', { tag: '@AC1' }, async ({ page }) => {",
    "  await page.goto('/');",
    "  await expect(page.getByRole('heading', { name: 'Ready' })).toBeVisible();",
    "});",
    "",
  ].join("\n"));
  git(checkout, ["add", "."]);
  git(checkout, ["commit", "-q", "-m", "delivery"]);
  try {
    const result = await captureDeliveryProof({ teamDir, commit: git(checkout, ["rev-parse", "HEAD"]), criteria: ["AC1"], repos: [repo] });
    assert.doesNotMatch(result.detail, /parent commit could not be built/);
    assert.equal(result.ok, true, result.detail);
    assert.equal(result.manifest?.scoring?.failToPass.ok, true, JSON.stringify(result.manifest?.scoring));
  } finally {
    rmSync(teamDir, { recursive: true, force: true });
  }
});

test("proof refuses a journey when the parent commit cannot be built", async () => {
  const built = product({ baseHeading: "Ready", headHeading: "Ready", existingPasses: true, journeyPasses: true, parentBuildFails: true });
  try {
    const result = await captureDeliveryProof({ teamDir: built.teamDir, commit: built.commit, criteria: ["AC1"], repos: [repo] });
    assert.equal(result.ok, false, result.detail);
    assert.match(result.detail, /Fix: the parent commit could not be built/);
  } finally {
    rmSync(built.teamDir, { recursive: true, force: true });
  }
});

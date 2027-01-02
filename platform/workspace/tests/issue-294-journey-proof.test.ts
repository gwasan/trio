import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { captureDeliveryProof, proofProblems } from "../src/delivery-proof.ts";
import type { TargetRepo } from "../src/schema.ts";
import { bootProductHttp } from "../src/product-gate.ts";

const criterion = "The home page shows Ready";
const repo: TargetRepo = { name: "web", repo: "example/web", defaultBranch: "main", role: "frontend" };

function git(dir: string, args: string[]): void {
  const result = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}

function product(text: string, journey: boolean): { teamDir: string; checkout: string; commit: string } {
  const teamDir = mkdtempSync(join(tmpdir(), "trio-proof-run-"));
  const checkout = join(teamDir, "checkout", "example__web");
  mkdirSync(join(checkout, "tests"), { recursive: true });
  writeFileSync(
    join(checkout, "package.json"),
    JSON.stringify({ name: "web", private: true, type: "module", scripts: { start: "node server.mjs" } }),
  );
  writeFileSync(
    join(checkout, "server.mjs"),
    [
      "import { createServer } from 'node:http';",
      "const port = Number(process.env.PORT ?? 3000);",
      "createServer((_req, res) => {",
      "  res.writeHead(200, { 'content-type': 'text/html' });",
      "  res.end('<!doctype html><html><body><h1>" + text + "</h1></body></html>');",
      "}).listen(port, '127.0.0.1');",
      "",
    ].join("\n"),
  );
  if (journey) {
    writeFileSync(
      join(checkout, "tests", "home.spec.ts"),
      [
        "import { expect, test } from '@playwright/test';",
        "test('" + criterion + "', { tag: '@AC1' }, async ({ page }) => {",
        "  await page.goto('/');",
        "  await expect(page.getByRole('heading', { name: 'Ready' })).toBeVisible();",
        "});",
        "",
      ].join("\n"),
    );
  }
  writeFileSync(join(checkout, "playwright.config.mjs"), "export default {}\n");
  git(checkout, ["init", "-q"]);
  git(checkout, ["config", "user.email", "proof@example.com"]);
  git(checkout, ["config", "user.name", "Proof"]);
  git(checkout, ["add", "."]);
  git(checkout, ["commit", "-q", "-m", "product"]);
  const commit = spawnSync("git", ["-C", checkout, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  return { teamDir, checkout, commit };
}

test("a page that loads but shows the wrong result fails proof", async () => {
  const built = product("Broken", true);
  try {
    const result = await captureDeliveryProof({
      teamDir: built.teamDir,
      commit: built.commit,
      criteria: ["AC1"],
      repos: [repo],
    });
    assert.equal(result.ok, false, result.detail);
    const problems = proofProblems({ teamDir: built.teamDir, commit: built.commit, criteria: ["AC1"] });
    assert.equal(problems.length > 0, true);
    assert.match(problems.join("\n") + result.detail, /did not pass|no journey proof/);
  } finally {
    rmSync(built.teamDir, { recursive: true, force: true });
  }
});

test("a criterion with no journey fails proof", async () => {
  const built = product("Ready", false);
  try {
    const result = await captureDeliveryProof({
      teamDir: built.teamDir,
      commit: built.commit,
      criteria: ["AC1"],
      repos: [repo],
    });
    assert.equal(result.ok, false);
    assert.match(result.detail, /acceptance criterion has no journey/);
  } finally {
    rmSync(built.teamDir, { recursive: true, force: true });
  }
});

test("a journey that asserts the right result passes proof at desktop and 390px", async () => {
  const built = product("Ready", true);
  try {
    const result = await captureDeliveryProof({
      teamDir: built.teamDir,
      commit: built.commit,
      criteria: ["AC1"],
      repos: [repo],
    });
    assert.equal(result.ok, true, result.detail);
    assert.equal(result.manifest?.shots[0]?.passed, true);
    assert.equal(result.manifest?.shots[0]?.journey, "tests/home.spec.ts");
    assert.deepEqual(proofProblems({ teamDir: built.teamDir, commit: built.commit, criteria: ["AC1"] }), []);
  } finally {
    rmSync(built.teamDir, { recursive: true, force: true });
  }
});

test("a monorepo proves its website against its own data service", async () => {
  const teamDir = mkdtempSync(join(tmpdir(), "trio-proof-monorepo-"));
  const checkout = join(teamDir, "checkout", "example__web");
  try {
    const put = (rel: string, content: string) => {
      mkdirSync(join(checkout, rel, ".."), { recursive: true });
      writeFileSync(join(checkout, rel), content);
    };
    put("turbo.json", JSON.stringify({ tasks: {} }));
    put("apps/alpha-web/playwright.config.mjs", "export default {}\n");
    put("package.json", JSON.stringify({ name: "monorepo", private: true }));
    for (const name of ["alpha-api", "alpha-web"]) {
      put("apps/" + name + "/package.json", JSON.stringify({ name, private: true, type: "module", scripts: { start: "node server.mjs" } }));
    }
    put("apps/alpha-api/server.mjs", [
      "import { createServer } from 'node:http';",
      "createServer((_req, res) => {",
      "  res.writeHead(200, { 'content-type': 'application/json' });",
      "  res.end(JSON.stringify({ status: 'Ready' }));",
      "}).listen(Number(process.env.PORT), '127.0.0.1');",
    ].join("\n"));
    put("apps/alpha-web/server.mjs", [
      "import { createServer } from 'node:http';",
      "createServer(async (req, res) => {",
      "  const data = await (await fetch(process.env.API_URL ? process.env.API_URL + '/health' : 'data:application/json,' + encodeURIComponent(JSON.stringify({status:'Ready'})))).json();",
      "  if (req.url === '/health') {",
      "    res.writeHead(200, { 'content-type': 'application/json' });",
      "    res.end(JSON.stringify(data));",
      "    return;",
      "  }",
      "  res.writeHead(200, { 'content-type': 'text/html' });",
      "  res.end('<html><head><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"></head><body><h1>' + data.status + '</h1></body></html>');",
      "}).listen(Number(process.env.PORT), '127.0.0.1');",
    ].join("\n"));
    put("apps/alpha-web/tests/home.spec.ts", [
      "import { expect, test } from '@playwright/test';",
      "test('" + criterion + "', { tag: '@AC1' }, async ({ page }) => {",
      "  await page.goto('/');",
      "  await expect(page.getByRole('heading', { name: 'Ready' })).toBeVisible();",
      "});",
    ].join("\n"));
    git(checkout, ["init", "-q"]);
    git(checkout, ["config", "user.email", "proof@example.com"]);
    git(checkout, ["config", "user.name", "Proof"]);
    git(checkout, ["add", "."]);
    git(checkout, ["commit", "-q", "-m", "product"]);
    const commit = spawnSync("git", ["-C", checkout, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    const result = await captureDeliveryProof({ teamDir, commit, criteria: ["AC1"], repos: [{ name: "app", repo: "example/web", defaultBranch: "main", role: "fullstack" }] });
    assert.equal(result.ok, true, result.detail);
    const booted = await bootProductHttp(checkout);
    assert.equal(booted.ok, true, booted.out);
  } finally {
    rmSync(teamDir, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { linkPortalBrowserCheckers } from "../src/generate.ts";
import { productGateScript } from "../src/product-gate.ts";
import "./fixture-browser-checkers.ts";

const repoRoot = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");

function put(dir: string, path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

function workspaceProduct(appDependencies: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "trio-checker-decl-"));
  put(root, "package.json", JSON.stringify({ name: "web-monorepo", private: true, scripts: { start: "node -e 0" } }));
  put(root, "pnpm-workspace.yaml", "packages:\n  - apps/*\n");
  put(root, "apps/web/package.json", JSON.stringify({ name: "web", private: true, devDependencies: appDependencies }));
  return root;
}

function fakeCheckerSource(version = "0.0.0"): string {
  const root = mkdtempSync(join(tmpdir(), "trio-checker-src-"));
  for (const name of ["playwright", "playwright-core", "@playwright/test", "@axe-core/playwright", "axe-core"]) {
    put(root, join(name, "package.json"), JSON.stringify({ name, version }));
  }
  return root;
}

function linked(root: string, name: string): boolean {
  return existsSync(join(root, "node_modules", name, "package.json"));
}

function linkedVersion(root: string, name: string): string {
  return JSON.parse(readFileSync(join(root, "node_modules", name, "package.json"), "utf8")).version as string;
}

function runWrapper(root: string): void {
  const ran = spawnSync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: root, encoding: "utf8" });
  assert.equal(ran.status, 0, String(ran.stdout ?? "") + String(ran.stderr ?? ""));
}

function smallProduct(): string {
  const dir = mkdtempSync(join(tmpdir(), "trio-checker-closed-"));
  put(dir, "package.json", JSON.stringify({ name: "small-web", private: true, scripts: { start: "node server.mjs" } }));
  const html = '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Home</title></head><body><main><h1>Home</h1></main></body></html>';
  put(dir, "server.mjs", [
    'import { createServer } from "node:http";',
    "createServer((req, res) => {",
    '  if (req.url === "/health") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ status: "ok" })); return; }',
    '  if (req.url === "/favicon.ico") { res.writeHead(204); res.end(); return; }',
    '  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });',
    "  res.end(" + JSON.stringify(html) + ");",
    '}).listen(Number(process.env.PORT), "127.0.0.1");',
    "",
  ].join("\n"));
  put(dir, "scripts/trio-product-gate.mjs", productGateScript("node"));
  put(dir, "Dockerfile", ["FROM node:22-alpine", "USER node", "HEALTHCHECK CMD node -e 0", 'CMD ["node", "server.mjs"]', ""].join("\n"));
  put(dir, "bin/docker", "#!/bin/sh\nexit 0\n");
  chmodSync(join(dir, "bin/docker"), 0o755);
  const playwright = join(repoRoot, "node_modules", "@playwright", "test");
  mkdirSync(join(dir, "node_modules", "@playwright"), { recursive: true });
  symlinkSync(playwright, join(dir, "node_modules", "@playwright", "test"), "dir");
  return dir;
}

test("a checker declared only in a workspace app is linked", () => {
  const root = workspaceProduct({ "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" });
  const source = fakeCheckerSource();
  try {
    runWrapper(root);
    assert.equal(linked(root, "@playwright/test"), true);
    assert.equal(linked(root, "@axe-core/playwright"), true);
    rmSync(join(root, "node_modules"), { recursive: true, force: true });
    linkPortalBrowserCheckers(root, source);
    assert.equal(linked(root, "@playwright/test"), true);
    assert.equal(linked(root, "@axe-core/playwright"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(source, { recursive: true, force: true });
  }
});

test("an undeclared product gets Trio checkers linked", () => {
  const root = workspaceProduct({});
  const source = fakeCheckerSource();
  const previous = process.env.TRIO_CHECKER_SOURCE;
  try {
    process.env.TRIO_CHECKER_SOURCE = source;
    runWrapper(root);
    assert.equal(linked(root, "@playwright/test"), true);
    assert.equal(linked(root, "@axe-core/playwright"), true);
    rmSync(join(root, "node_modules"), { recursive: true, force: true });
    linkPortalBrowserCheckers(root, source);
    assert.equal(linked(root, "@playwright/test"), true);
    assert.equal(linked(root, "@axe-core/playwright"), true);
  } finally {
    if (previous === undefined) delete process.env.TRIO_CHECKER_SOURCE;
    else process.env.TRIO_CHECKER_SOURCE = previous;
    rmSync(root, { recursive: true, force: true });
    rmSync(source, { recursive: true, force: true });
  }
});

test("a product with its own declared checker keeps that copy", () => {
  const root = workspaceProduct({ "@playwright/test": "9.9.9", "@axe-core/playwright": "9.9.9" });
  const source = fakeCheckerSource("0.0.0");
  try {
    put(root, "node_modules/@playwright/test/package.json", JSON.stringify({ name: "@playwright/test", version: "9.9.9" }));
    put(root, "node_modules/@axe-core/playwright/package.json", JSON.stringify({ name: "@axe-core/playwright", version: "9.9.9" }));
    linkPortalBrowserCheckers(root, source);
    assert.equal(linkedVersion(root, "@playwright/test"), "9.9.9");
    assert.equal(linkedVersion(root, "@axe-core/playwright"), "9.9.9");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(source, { recursive: true, force: true });
  }
});

test("a missing checker source makes the gate fail closed", () => {
  const root = workspaceProduct({});
  const closed = smallProduct();
  const source = mkdtempSync(join(tmpdir(), "trio-checker-missing-"));
  const previous = process.env.TRIO_CHECKER_SOURCE;
  try {
    process.env.TRIO_CHECKER_SOURCE = source;
    runWrapper(root);
    assert.equal(linked(root, "@playwright/test"), false);
    assert.equal(linked(root, "@axe-core/playwright"), false);
    linkPortalBrowserCheckers(root, source);
    assert.equal(linked(root, "@playwright/test"), false);
    assert.equal(linked(root, "@axe-core/playwright"), false);
    const prefixed = spawnSync("npm", ["prefix"], { cwd: closed, encoding: "utf8" });
    assert.equal(prefixed.status, 0, String(prefixed.stderr ?? ""));
    assert.equal(linked(closed, "@axe-core/playwright"), false);
    const gate = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], {
      cwd: closed,
      encoding: "utf8",
      timeout: 120000,
      env: { ...process.env, PATH: join(closed, "bin") + ":" + (process.env.PATH ?? ""), NODE_PATH: join(repoRoot, "node_modules"), TRIO_CHECKER_SOURCE: source },
    });
    const out = String(gate.stdout ?? "") + String(gate.stderr ?? "");
    assert.equal(gate.status, 1, out);
    assert.match(out, /@axe-core\/playwright could not be loaded/);
  } finally {
    if (previous === undefined) delete process.env.TRIO_CHECKER_SOURCE;
    else process.env.TRIO_CHECKER_SOURCE = previous;
    rmSync(root, { recursive: true, force: true });
    rmSync(closed, { recursive: true, force: true });
    rmSync(source, { recursive: true, force: true });
  }
});

test("a playwright declaration links @playwright/test in both paths", () => {
  const root = workspaceProduct({ playwright: "1.66.0" });
  const source = fakeCheckerSource();
  try {
    runWrapper(root);
    assert.equal(linked(root, "@playwright/test"), true);
    rmSync(join(root, "node_modules"), { recursive: true, force: true });
    linkPortalBrowserCheckers(root, source);
    assert.equal(linked(root, "@playwright/test"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(source, { recursive: true, force: true });
  }
});

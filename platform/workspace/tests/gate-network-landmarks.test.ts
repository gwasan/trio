import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { productGateScript } from "../src/product-gate.ts";
import { dockerFixture, failures, runBuilderGate } from "./fixtures/recorded-gate.ts";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const nl = String.fromCharCode(10);

function put(dir: string, path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

function product(body: string, journeyRequest?: string): string {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "trio-network-gate-"));
  put(dir, "package.json", JSON.stringify({ name: "small-web", private: true, scripts: { start: "node server.mjs" } }));
  const html = '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Home</title></head><body>' + body + "</body></html>";
  put(dir, "server.mjs", [
    'import { createServer } from "node:http";',
    "createServer((req, res) => {",
    '  if (req.url === "/health") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ status: "ok" })); return; }',
    '  if (req.url === "/favicon.ico") { res.writeHead(204); res.end(); return; }',
    '  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });',
    "  res.end(" + JSON.stringify(html) + ");",
    '}).listen(Number(process.env.PORT), "127.0.0.1");',
    "",
  ].join(nl));
  put(dir, "scripts/trio-product-gate.mjs", productGateScript("node"));
  put(dir, "Dockerfile", dockerFixture);
  for (const name of ["@playwright/test", "@axe-core/playwright"]) {
    const target = join(dir, "node_modules", name);
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(realpathSync(join(repo, "node_modules", name)), target, "dir");
  }
  if (journeyRequest !== undefined) {
    put(dir, "pnpm-workspace.yaml", ["packages:", "  - apps/*", ""].join(nl));
    put(dir, "pnpm-lock.yaml", ["lockfileVersion: '9.0'", "importers:", "  .: {}", ""].join(nl));
    mkdirSync(join(dir, "apps/shop-web/node_modules/@playwright"), { recursive: true });
    symlinkSync(realpathSync(join(repo, "node_modules/@playwright/test")), join(dir, "apps/shop-web/node_modules/@playwright/test"), "dir");
    put(dir, "apps/shop-web/package.json", JSON.stringify({ name: "shop-web", private: true }));
    put(dir, "apps/shop-web/tests/action.spec.ts", [
      'import { expect, test } from "@playwright/test";',
      'test("action sends a browser request", async ({ page }) => {',
      '  await page.goto("/");',
      "  await page.evaluate(async (url) => { await fetch(url, { mode: \"no-cors\" }).then(() => undefined, () => undefined); }, " + JSON.stringify(journeyRequest) + ");",
      '  await expect(page.locator("main")).toBeVisible();',
      "});",
      "",
    ].join(nl));
  }
  return dir;
}

function run(body: string, journeyRequest?: string) {
  const dir = product(body, journeyRequest);
  try {
    return runBuilderGate(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("same-origin, data and blob requests pass with one main landmark", { timeout: 120000 }, () => {
  const result = run('<main><h1>Home</h1></main><script>fetch("/health"); fetch("data:text/plain,hello"); fetch(URL.createObjectURL(new Blob(["hello"])));<\/script>', "/health");
  assert.equal(result.status, 0, failures(result.out));
});

test("a rendered page requesting another local origin fails", { timeout: 120000 }, () => {
  const result = run('<main><h1>Home</h1></main><script>fetch("http://localhost:3001/health").catch(() => undefined);<\/script>');
  assert.equal(result.status, 1, failures(result.out));
  assert.match(result.out, /browser request to http:\/\/localhost:3001\/health.*not same-origin/);
});

test("a cross-origin request made only during a journey fails", { timeout: 120000 }, () => {
  const result = run("<main><h1>Home</h1></main>", "http://127.0.0.1:9/journey-only");
  assert.equal(result.status, 1, failures(result.out));
  assert.match(result.out, /browser request to http:\/\/127\.0\.0\.1:9\/journey-only.*not same-origin/, failures(result.out));
});

test("axe rejects nested and duplicate main landmarks", { timeout: 120000 }, () => {
  const result = run("<main><h1>Home</h1><main>Nested</main></main>");
  assert.equal(result.status, 1, failures(result.out));
  assert.match(result.out, /landmark-no-duplicate-main/);
  assert.match(result.out, /landmark-main-is-top-level/);
});


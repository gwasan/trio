import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { FONT_EVIDENCE_PREFIX, observeGateFonts } from "../src/font-evidence.ts";
import { productGateScript } from "../src/product-gate.ts";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const playwrightPackage = realpathSync(join(repo, "node_modules/@playwright/test"));
const playwrightVersion = (JSON.parse(readFileSync(join(playwrightPackage, "package.json"), "utf8")) as { version: string }).version;

type Evidence = {
  url: string;
  port: string;
  computedFont: string;
  resolvedFont: string;
  playwrightVersion: string;
  chromiumExecutable: string;
  chromiumVersion: string;
  stylesheets: { url: string; status: number; contentType: string }[];
};

function put(dir: string, path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

function product(css: string, gate: string): string {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "trio-font-gate-"));
  put(dir, "package.json", JSON.stringify({ name: "small-web", private: true, scripts: { start: "node server.mjs" } }));
  const html = '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Home</title><link rel="stylesheet" href="/site.css"></head><body><main><h1>Home</h1></main></body></html>';
  put(dir, "server.mjs", [
    'import { createServer } from "node:http";',
    "createServer((req, res) => {",
    '  if (req.url === "/health") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ status: "ok" })); return; }',
    '  if (req.url === "/favicon.ico") { res.writeHead(204); res.end(); return; }',
    '  if (req.url === "/site.css") { res.writeHead(200, { "content-type": "text/css; charset=utf-8" }); res.end(' + JSON.stringify(css) + "); return; }",
    '  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });',
    "  res.end(" + JSON.stringify(html) + ");",
    '}).listen(Number(process.env.PORT), "127.0.0.1");',
    "",
  ].join("\n"));
  put(dir, "next.config.js", "module.exports = {};\n");
  put(dir, "app/globals.css", css + "\n");
  put(dir, "app/layout.jsx", 'import "./globals.css";\nexport default function RootLayout({ children }) { return <html lang="en"><body>{children}</body></html>; }\n');
  put(dir, "app/page.jsx", "export default function Page() { return <main><h1>Home</h1></main>; }\n");
  put(dir, "Dockerfile", ["FROM node:22-alpine", "USER node", "HEALTHCHECK CMD node -e 0", 'CMD ["node", "server.mjs"]', ""].join("\n"));
  put(dir, "scripts/trio-product-gate.mjs", gate);
  for (const name of ["@playwright/test", "@axe-core/playwright"]) {
    const target = join(dir, "node_modules", name);
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(realpathSync(join(repo, "node_modules", name)), target, "dir");
  }
  return dir;
}

function runGate(dir: string, env: NodeJS.ProcessEnv = { ...process.env, CI: "" }): { status: number | null; out: string } {
  const ran = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], { cwd: dir, encoding: "utf8", timeout: 120000, env });
  return { status: ran.status, out: String(ran.stdout ?? "") + String(ran.stderr ?? "") };
}

function evidenceIn(out: string): Evidence[] {
  return out.split("\n").filter((line) => line.startsWith(FONT_EVIDENCE_PREFIX)).map((line) => JSON.parse(line.slice(FONT_EVIDENCE_PREFIX.length)) as Evidence);
}

function assertEvidence(out: string): void {
  const found = evidenceIn(out);
  assert.equal(found.length, 1, out);
  const evidence = found[0];
  assert.ok(evidence);
  assert.match(evidence.port, /^[0-9]+$/);
  assert.equal(evidence.url, "http://127.0.0.1:" + evidence.port + "/");
  assert.match(evidence.computedFont, /times new roman/i);
  assert.notEqual(evidence.resolvedFont, "unknown");
  assert.notEqual(evidence.resolvedFont, "");
  assert.equal(evidence.playwrightVersion, playwrightVersion);
  assert.equal(existsSync(evidence.chromiumExecutable), true, evidence.chromiumExecutable);
  assert.match(evidence.chromiumVersion, /^[0-9]+\.[0-9.]+$/);
  assert.deepEqual(evidence.stylesheets, [{ url: evidence.url + "site.css", status: 200, contentType: "text/css; charset=utf-8" }]);
}

test("the browser font finding prints the font, browser, stylesheet and address evidence", { timeout: 120000 }, () => {
  const dir = product("main { margin: 0; }", productGateScript("node"));
  try {
    const result = runGate(dir);
    assert.equal(result.status, 1, result.out);
    assert.match(result.out, /Fix: \/ renders in the browser default font Times New Roman\. Load app\/globals\.css with system-ui, -apple-system, sans-serif\./);
    assertEvidence(result.out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a page with a styled body font prints no font evidence", { timeout: 120000 }, () => {
  const dir = product("body { font-family: system-ui, sans-serif; }", productGateScript("node"));
  try {
    const result = runGate(dir);
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(evidenceIn(result.out), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an older gate without built-in evidence is observed without changing its file", { timeout: 120000 }, () => {
  const older = [
    'import { spawn } from "node:child_process";',
    'import { createServer } from "node:net";',
    'const probe = createServer(); await new Promise((done) => probe.listen(0, "127.0.0.1", done));',
    "const port = probe.address().port; await new Promise((done) => probe.close(done));",
    'const child = spawn(process.execPath, ["server.mjs"], { env: { ...process.env, PORT: String(port) }, stdio: "ignore" });',
    'const base = "http://127.0.0.1:" + port + "/";',
    "for (let i = 0; i < 100; i += 1) { try { await fetch(base); break; } catch { await new Promise((done) => setTimeout(done, 50)); } }",
    "const loaded = await import(" + JSON.stringify(pathToFileURL(join(playwrightPackage, "index.js")).href) + ");",
    "const playwright = loaded.chromium ? loaded : loaded.default;",
    "const browser = await playwright.chromium.launch({ headless: true });",
    "const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });",
    'await mobile.goto(base, { waitUntil: "networkidle" });',
    "const look = await mobile.evaluate(() => ({ font: getComputedStyle(document.body).fontFamily }));",
    "await browser.close(); child.kill();",
    'if (/times new roman/i.test(look.font)) { console.error("Fix: / renders in the browser default font Times New Roman."); process.exit(1); }',
    "",
  ].join("\n");
  const dir = product("main { margin: 0; }", older);
  const observer = observeGateFonts(older, process.env);
  try {
    assert.ok(observer);
    const result = runGate(dir, observer.env);
    assert.equal(result.status, 1, result.out);
    assert.match(result.out, /Fix: \/ renders/);
    assertEvidence(observer.evidence(result.out));
    assert.equal(observer.evidence("Fix: another finding."), "");
    assert.equal(readFileSync(join(dir, "scripts/trio-product-gate.mjs"), "utf8"), older);
    assert.equal(observeGateFonts(productGateScript("nextjs"), process.env), undefined);
  } finally {
    observer?.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

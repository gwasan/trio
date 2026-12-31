import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";

import { productGateScript } from "../src/product-gate.ts";
import { prepareMonorepoBaseline } from "../src/scaffold-prepare.ts";
import { createRecordedCheckout, failures, recordedSkip, runBuilderGate } from "./fixtures/recorded-gate.ts";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function put(dir: string, path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

function findPackage(name: string): string {
  const candidate = join(repo, "node_modules", name);
  if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
  throw new Error("Test dependency is missing: " + name);
}

function link(dir: string, name: string): void {
  const target = join(dir, "node_modules", name);
  mkdirSync(dirname(target), { recursive: true });
  symlinkSync(findPackage(name), target, "dir");
}

function smallProduct(options: { playwright?: boolean; axe?: "real" | "broken" | "none" } = {}): string {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "trio-fail-closed-"));
  put(dir, "package.json", JSON.stringify({ name: "small-web", private: true, scripts: { start: "node server.mjs" } }));
  const html = '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Home</title></head><body><main><h1>Home</h1></main></body></html>';
  put(dir, "server.mjs", [
    'import { createServer } from "node:http";',
    'createServer((req, res) => {',
    '  if (req.url === "/health") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ status: "ok" })); return; }',
    '  if (req.url === "/favicon.ico") { res.writeHead(204); res.end(); return; }',
    '  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });',
    "  res.end(" + JSON.stringify(html) + ");",
    '}).listen(Number(process.env.PORT), "127.0.0.1");',
    "",
  ].join(String.fromCharCode(10)));
  put(dir, "scripts/trio-product-gate.mjs", productGateScript("node"));
  put(dir, "Dockerfile", ["FROM node:22-alpine", "USER node", "HEALTHCHECK CMD node -e 0", 'CMD ["node", "server.mjs"]', ""].join(String.fromCharCode(10)));
  put(dir, "bin/docker", "#!/bin/sh" + String.fromCharCode(10) + "exit 0" + String.fromCharCode(10));
  chmodSync(join(dir, "bin/docker"), 0o755);
  if (options.playwright !== false) link(dir, "@playwright/test");
  if (options.axe === "real") link(dir, "@axe-core/playwright");
  if (options.axe === "broken") {
    put(dir, "node_modules/@axe-core/playwright/package.json", JSON.stringify({ name: "@axe-core/playwright", main: "index.js" }));
    put(dir, "node_modules/@axe-core/playwright/index.js", 'throw new Error("damaged accessibility checker");');
  }
  return dir;
}

function runSmall(dir: string, extra: NodeJS.ProcessEnv = {}) {
  return runBuilderGate(dir, { PATH: join(dir, "bin") + ":" + (process.env.PATH ?? ""), ...extra });
}

function withSmall(options: Parameters<typeof smallProduct>[0], action: (dir: string) => void): void {
  const dir = smallProduct(options);
  try {
    action(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("an accessible page passes with checkers installed in the application", () => {
  withSmall({ axe: "real" }, (dir) => {
    const result = runSmall(dir);
    assert.equal(result.status, 0, failures(result.out));
    assert.match(result.out, /trio-product-gate: ok/);
  });
});

test("the gate fails closed when accessibility or browser checkers cannot load", () => {
  withSmall({ axe: "none" }, (dir) => {
    const external = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "trio-external-checkers-"));
    try {
      link(external, "@axe-core/playwright");
      const axeModules = dirname(dirname(findPackage("@axe-core/playwright")));
      if (existsSync(join(axeModules, "axe-core"))) symlinkSync(realpathSync(join(axeModules, "axe-core")), join(external, "node_modules/axe-core"));
      for (const ci of ["", "true"]) {
        const result = runSmall(dir, { CI: ci, NODE_PATH: join(external, "node_modules") });
        assert.equal(result.status, 1, result.out);
        assert.match(result.out, /@axe-core\/playwright could not be loaded/);
        assert.doesNotMatch(result.out, /trio-product-gate: ok/);
      }
    } finally {
      rmSync(external, { recursive: true, force: true });
    }
  });
  withSmall({ axe: "broken" }, (dir) => {
    const result = runSmall(dir);
    assert.equal(result.status, 1, result.out);
    assert.match(result.out, /@axe-core\/playwright could not be loaded.*damaged accessibility checker/);
  });
  withSmall({ playwright: false, axe: "real" }, (dir) => {
    const result = runSmall(dir, { NODE_PATH: join(repo, "node_modules") });
    assert.equal(result.status, 1, result.out);
    assert.match(result.out, /Playwright could not be loaded/);
  });
  withSmall({ axe: "real" }, (dir) => {
    const result = runSmall(dir, { PLAYWRIGHT_BROWSERS_PATH: join(dir, "missing-browsers") });
    assert.equal(result.status, 1, result.out);
    assert.match(result.out, /Chromium could not be launched/);
  });
  withSmall({ axe: "real" }, (dir) => {
    put(dir, "tsconfig.json", "{}");
    const result = runSmall(dir, { NODE_PATH: join(repo, "node_modules") });
    assert.equal(result.status, 1, result.out);
    assert.match(result.out, /TypeScript is required for typecheck/);
  });
});

test("prepare pins the accessibility checker in every web application only", () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "trio-prepare-axe-"));
  try {
    put(dir, "package.json", JSON.stringify({ name: "monorepo", private: true, scripts: { build: "turbo run build", test: "turbo run test" } }));
    put(dir, "pnpm-workspace.yaml", "packages:\n  - apps/*\n");
    put(dir, "turbo.json", JSON.stringify({ tasks: { build: {} } }));
    for (const app of ["shop-web", "admin-web"]) {
      put(dir, "apps/" + app + "/package.json", JSON.stringify({ name: app, private: true, scripts: { build: "tsc", start: "node server.mjs" }, dependencies: { next: "16.3.8" }, devDependencies: { "@axe-core/playwright": "^4.0.0" } }));
      put(dir, "apps/" + app + "/next.config.mjs", "export default {};\n");
    }
    put(dir, "apps/shop-api/package.json", JSON.stringify({ name: "shop-api", private: true, scripts: { build: "tsc", start: "node server.mjs" }, dependencies: { "@nestjs/core": "11.0.0" } }));
    prepareMonorepoBaseline(dir);
    prepareMonorepoBaseline(dir);
    for (const app of ["shop-web", "admin-web"]) {
      const pkg = JSON.parse(readFileSync(join(dir, "apps", app, "package.json"), "utf8"));
      assert.equal(pkg.devDependencies["@axe-core/playwright"], "4.14.1");
    }
    const api = JSON.parse(readFileSync(join(dir, "apps/shop-api/package.json"), "utf8"));
    assert.equal(api.devDependencies?.["@axe-core/playwright"], undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("builder-side gate on the recorded fourth attempt", { skip: recordedSkip }, () => {
  let dir = "";
  let builder: { status: number | null; out: string };
  before(() => {
    dir = createRecordedCheckout();
    builder = runBuilderGate(dir);
  }, { timeout: 600000 });
  after(() => {
    if (dir !== "") rmSync(dir, { recursive: true, force: true });
  });

  test("fails the fourth attempt on color-contrast without NODE_PATH", () => {
    const pkg = JSON.parse(readFileSync(join(dir, "apps/truecontact-web/package.json"), "utf8"));
    assert.equal(pkg.devDependencies["@axe-core/playwright"], "4.14.1");
    assert.equal(builder.status, 1, failures(builder.out));
    assert.match(builder.out, /axe-core found serious accessibility violations.*color-contrast/, failures(builder.out));
  });

  test("reports the same accessibility result when NODE_PATH is set", { timeout: 600000 }, () => {
    const other = runBuilderGate(dir, { NODE_PATH: join(repo, "node_modules"), CI: "true" });
    assert.equal(other.status, builder.status, failures(other.out));
    const select = (out: string) => [...new Set(out.split(String.fromCharCode(10)).filter((line) => line.includes("axe-core found")))].sort();
    assert.deepEqual(select(other.out), select(builder.out));
  });
});

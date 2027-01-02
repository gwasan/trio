import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { bootProductHttp } from "../src/product-gate.ts";
import {
  ensureApiHealthEndpoint,
  ensureMonorepoDockerfiles,
  prepareMonorepoBaseline,
  stripDisallowedComments,
  stripScaffoldComments,
} from "../src/scaffold-prepare.ts";

function temp(prefix: string): string {
  return mkdtempSync(join(process.env.TMPDIR || tmpdir(), prefix));
}

function write(root: string, rel: string, text: string): void {
  const path = join(root, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

const webServer = `import http from "node:http";
const port = Number(process.env.PORT || 3000);
http.createServer((req, res) => {
  if (req.url === "/favicon.ico") {
    res.writeHead(200, { "content-type": "image/x-icon" });
    res.end("icon");
    return;
  }
  res.writeHead(200, { "content-type": "text/html" });
  res.end('<!doctype html><html lang="en"><head><title>Home</title><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><main>home</main></body></html>');
}).listen(port, "127.0.0.1");
`;

function apiServer(health: boolean): string {
  return `import http from "node:http";
const port = Number(process.env.PORT || 3001);
http.createServer((req, res) => {
  if (req.url === "/health" && ${health ? "true" : "false"}) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
    return;
  }
  if (req.url === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("Hello World!");
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ statusCode: 404 }));
}).listen(port, "127.0.0.1");
`;
}

function monorepo(health: boolean): string {
  const root = temp("trio-prepare-");
  write(root, "package.json", JSON.stringify({ name: "monorepo", private: true, scripts: { build: "turbo run build", test: "turbo run test" } }) + "\n");
  write(root, "pnpm-workspace.yaml", "packages:\n  - apps/*\n  - packages/*\n");
  write(root, "turbo.json", JSON.stringify({ tasks: { build: { dependsOn: ["^build"] } } }) + "\n");
  write(root, "apps/shop-web/package.json", JSON.stringify({ name: "web", private: true, scripts: { build: "node -e \"\"", start: "node server.mjs" } }) + "\n");
  write(root, "apps/shop-api/package.json", JSON.stringify({ name: "shop-api", private: true, scripts: { build: "node -e \"\"", start: "node server.mjs" } }) + "\n");
  write(root, "apps/shop-web/server.mjs", webServer);
  write(root, "apps/shop-api/server.mjs", apiServer(health));
  write(root, "apps/shop-api/src/app.controller.ts", "import { Controller, Get } from '@nestjs/common';\n\n@Controller()\nexport class AppController {\n  @Get()\n  getHello(): string {\n    return 'Hello World!';\n  }\n}\n");
  write(root, "apps/shop-api/src/app.module.ts", "const note = 1;\n// scaffold comment without a url\nexport const value = note;\n// see https://example.com/upstream\n");
  return root;
}

test("an API that returns HTML hello is not rejected for a missing favicon", async () => {
  const root = monorepo(false);
  try {
    const booted = await bootProductHttp(root);
    assert.equal(booted.ok, false, booted.out);
    assert.doesNotMatch(booted.out, /favicon/i);
    assert.match(booted.out, /API app and must expose GET \/health/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an API with GET /health passes even when GET / is HTML and favicon is missing", async () => {
  const root = monorepo(true);
  try {
    const booted = await bootProductHttp(root);
    assert.equal(booted.ok, true, booted.out);
    assert.match(booted.out, /apps\/shop-api: GET \/health HTTP 200 JSON/);
    assert.match(booted.out, /apps\/shop-web: GET \/ HTTP 200 HTML/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("prepare writes each Dockerfile with the package.json name, not the folder name", () => {
  const root = monorepo(true);
  try {
    const written = ensureMonorepoDockerfiles(root);
    assert.equal(written.includes("apps/shop-web/Dockerfile"), true);
    const web = readFileSync(join(root, "apps/shop-web/Dockerfile"), "utf8");
    const api = readFileSync(join(root, "apps/shop-api/Dockerfile"), "utf8");
    assert.match(web, /turbo prune web --docker/);
    assert.doesNotMatch(web, /turbo prune shop-web --docker/);
    assert.match(api, /turbo prune shop-api --docker/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("comment stripping removes disallowed comments and keeps an external URL comment", () => {
  const stripped = stripDisallowedComments("const a = 1;\n// scaffold comment without a url\nconst b = 2;\n// see https://example.com/upstream\n");
  assert.doesNotMatch(stripped, /scaffold comment/);
  assert.match(stripped, /https:\/\/example.com\/upstream/);
  const root = monorepo(true);
  try {
    const changed = stripScaffoldComments(root);
    assert.equal(changed.includes("apps/shop-api/src/app.module.ts"), true);
    const text = readFileSync(join(root, "apps/shop-api/src/app.module.ts"), "utf8");
    assert.doesNotMatch(text, /scaffold comment/);
    assert.match(text, /https:\/\/example.com\/upstream/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("prepare adds GET /health to an API controller that lacks it", () => {
  const root = monorepo(true);
  try {
    const written = ensureApiHealthEndpoint(root);
    assert.deepEqual(written, ["apps/shop-api/src/app.controller.ts"]);
    const text = readFileSync(join(root, "apps/shop-api/src/app.controller.ts"), "utf8");
    assert.match(text, /@Get\('health'\)/);
    assert.match(text, /status: 'ok'/);
    assert.deepEqual(ensureApiHealthEndpoint(root), []);
    prepareMonorepoBaseline(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

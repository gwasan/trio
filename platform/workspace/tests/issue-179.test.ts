import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { openWorkspaceMemory } from "../../team-store/src/workspace-memory.ts";
import { detectStackId, resolveStackAdapter } from "../src/adapters/index.ts";
import { activeApiContracts, apiContractPrompt, extractApiContracts, recordApiContracts } from "../src/api-contract.ts";
import { loadTargetRepos, resolveTargetRoot } from "../src/config.ts";
import { handleChat } from "../src/engine.ts";
import { openTeamStore } from "../../team-store/src/index.ts";
import { createWorkspaceProvider } from "../src/provider.ts";
import { generateProduct } from "../src/generate.ts";
import { generateWorkspaceProducts } from "../src/generate-products.ts";
import { refreshRepoMemory } from "../src/memory-refresh.ts";
import { attachProductGate, productGateScript } from "../src/product-gate.ts";
import {
  dualMonorepoProducts,
  loadProductWorkspace,
  parseProductWorkspace,
  productsForTeam,
} from "../src/product-config.ts";
import type { ModelProvider } from "../../model-provider/src/index.ts";
import "./fixture-browser-checkers.ts";

function temp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function gateEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, NODE_PATH: join(process.cwd(), "node_modules"), ...extra };
}

function installProduct(checkout: string): void {
  const ran = existsSync(join(checkout, "pnpm-workspace.yaml"))
    ? spawnSync("pnpm", ["install", "--frozen-lockfile"], { cwd: checkout, encoding: "utf8", timeout: 180_000, env: gateEnv() })
    : spawnSync("npm", ["install", "--no-audit", "--no-fund"], { cwd: checkout, encoding: "utf8", timeout: 180_000, env: gateEnv() });
  assert.equal(ran.status, 0, `${ran.stdout}\n${ran.stderr}`);
}

function generateDual(root: string): void {
  writeFileSync(
    join(root, "trio.config.yaml"),
    `products:
  - name: web
    repo: example/web
    role: frontend
    stack: nextjs
    path: products/web
  - name: api
    repo: example/api
    role: backend
    stack: nestjs
    path: products/api
`,
  );
  generateWorkspaceProducts(root);
}

function runGate(checkout: string, extra: NodeJS.ProcessEnv = {}, args: string[] = []): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, ["scripts/trio-product-gate.mjs", ...args], {
    cwd: checkout,
    encoding: "utf8",
    timeout: 300_000,
    env: gateEnv(extra),
  });
}

function whichBin(name: string): string {
  const ran = spawnSync("which", [name], { encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stderr);
  return String(ran.stdout).trim();
}

function pathWithoutDocker(): string {
  const dir = mkdtempSync(join(tmpdir(), "trio-179-bin-"));
  symlinkSync(process.execPath, join(dir, "node"));
  symlinkSync(whichBin("npm"), join(dir, "npm"));
  symlinkSync(whichBin("sh"), join(dir, "sh"));
  return dir;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address !== null && typeof address === "object" ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
    server.on("error", reject);
  });
}

async function waitForHttp(url: string, timeoutMs: number): Promise<number> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.status === 200) return 200;
    } catch {
      continue;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return 0;
}

function stopChild(child: ReturnType<typeof spawn>): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      return;
    }
  }
}

test("single-repo trio.config.yaml stays backward compatible", () => {
  const parsed = parseProductWorkspace("app: demo\nteams:\n  - lookup\nmodels:\n  - openai.gpt-oss-20b-1:0\n");
  assert.deepEqual(parsed.products, []);
  assert.deepEqual(parsed.models, ["openai.gpt-oss-20b-1:0"]);
  const root = temp("trio-179-single-");
  try {
    writeFileSync(join(root, "trio.config.yaml"), "app: demo\nteams:\n  - lookup\n");
    mkdirSync(join(root, "config/teams/team-a"), { recursive: true });
    writeFileSync(
      join(root, "config/teams/team-a/team.yaml"),
      "team: team-a\nextra_checks: []\ntools: []\ntargetRepos:\n  - name: shop\n    repo: example/shop\n    defaultBranch: main\n",
    );
    const repos = loadTargetRepos(root, "team-a");
    assert.equal(repos.length, 1);
    assert.equal(repos[0]?.repo, "example/shop");
    assert.equal(repos[0]?.stack, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("dual-monorepo products parse with role, stack, and team scope", () => {
  const text = `products:
  - name: web
    repo: example/web
    role: frontend
    stack: nextjs
    path: products/web
    teams: [web, product]
  - name: api
    repo: example/api
    role: backend
    stack: nestjs
    path: products/api
    teams: [api, product]
role_models:
  chat: openai.gpt-oss-20b-1:0
  engineer: amazon.nova-lite-v1:0
`;
  const parsed = parseProductWorkspace(text);
  assert.equal(parsed.products.length, 2);
  assert.equal(parsed.products[0]?.role, "frontend");
  assert.equal(parsed.products[0]?.stack, "nextjs");
  assert.equal(parsed.products[1]?.role, "backend");
  assert.equal(parsed.products[1]?.stack, "nestjs");
  assert.equal(parsed.roleModels.chat, "openai.gpt-oss-20b-1:0");
  assert.equal(parsed.roleModels.engineer, "amazon.nova-lite-v1:0");
  assert.deepEqual(
    productsForTeam(parsed, "web").map((item) => item.name),
    ["web"],
  );
  assert.deepEqual(
    productsForTeam(parsed, "product").map((item) => item.name),
    ["web", "api"],
  );
  const reposAlias = parseProductWorkspace(`repos:
  - name: shop
    repo: example/shop
    role: fullstack
    stack: node
`);
  assert.equal(reposAlias.products[0]?.stack, "node");
});

test("trio generate writes Next.js and NestJS monorepos from config", () => {
  const root = temp("trio-179-generate-");
  try {
    const products = dualMonorepoProducts({ frontendRepo: "example/web", backendRepo: "example/api" });
    writeFileSync(
      join(root, "trio.config.yaml"),
      `products:\n${products
        .map(
          (product) =>
            `  - name: ${product.name}\n    repo: ${product.repo}\n    defaultBranch: main\n    role: ${product.role}\n    stack: ${product.stack}\n    path: ${product.path}\n`,
        )
        .join("")}`,
    );
    const generated = generateWorkspaceProducts(root);
    assert.deepEqual(generated.products, ["web", "api"]);
    assert.equal(readFileSync(join(root, "products/web/apps/web/next.config.js"), "utf8").includes("reactStrictMode"), true);
    assert.equal(readFileSync(join(root, "products/api/apps/api/nest-cli.json"), "utf8").includes("sourceRoot"), true);
    assert.equal(readFileSync(join(root, "products/web/scripts/trio-product-gate.mjs"), "utf8").includes("360"), true);
    assert.equal(readFileSync(join(root, "products/api/scripts/trio-product-gate.mjs"), "utf8").includes("nest-cli.json"), true);
    const webPkg = readFileSync(join(root, "products/web/package.json"), "utf8");
    const apiPkg = readFileSync(join(root, "products/api/package.json"), "utf8");
    assert.equal(webPkg.includes("process.exit(0)"), false);
    assert.equal(apiPkg.includes("process.exit(0)"), false);
    assert.equal(webPkg.includes("turbo run typecheck"), true);
    assert.equal(webPkg.includes("turbo run lint"), true);
    assert.equal(webPkg.includes("turbo run build"), true);
    assert.equal(apiPkg.includes("turbo run typecheck"), true);
    assert.equal(apiPkg.includes("turbo run lint"), true);
    assert.equal(apiPkg.includes("turbo run build"), true);
    assert.equal(existsSync(join(root, "products/web/server.js")), false);
    assert.equal(existsSync(join(root, "products/api/server.js")), false);
    assert.equal(readFileSync(join(root, "products/web/apps/web/app/page.tsx"), "utf8").includes("Live data from the backend"), false);
    assert.equal(readFileSync(join(root, "products/web/apps/web/app/page.tsx"), "utf8").includes('className="hero"'), true);
    assert.equal(readFileSync(join(root, "products/web/apps/web/app/layout.tsx"), "utf8").includes('import "./globals.css"'), true);
    assert.equal(existsSync(join(root, "products/web/apps/web/app/globals.css")), true);
    assert.equal(readFileSync(join(root, "products/web/apps/web/app/items/route.ts"), "utf8").includes("POST"), true);
    assert.equal(readFileSync(join(root, "products/api/apps/api/src/items.controller.ts"), "utf8").includes("@Post()"), true);
    assert.equal(readFileSync(join(root, "products/api/apps/api/package.json"), "utf8").includes("@nestjs/core"), true);
    assert.equal(readFileSync(join(root, "products/api/apps/api/package.json"), "utf8").includes("@nestjs/platform-express"), true);
    for (const name of ["web", "api"]) {
      const ignore = readFileSync(join(root, "products", name, ".gitignore"), "utf8");
      assert.equal(ignore.includes("node_modules/"), true);
      assert.equal(ignore.includes(".next/"), true);
      assert.equal(ignore.includes("dist/"), true);
      assert.equal(ignore.includes("next-env.d.ts"), true);
    }
    const loaded = loadProductWorkspace(root);
    assert.equal(loaded.products.length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stack adapters resolve nextjs, nestjs, and node and emit matching gates", () => {
  assert.equal(resolveStackAdapter("nextjs").id, "nextjs");
  assert.equal(resolveStackAdapter("nestjs").id, "nestjs");
  assert.equal(resolveStackAdapter("node").id, "node");
  assert.equal(resolveStackAdapter("unknown").id, "node");
  const nextGate = productGateScript("nextjs");
  const nestGate = productGateScript("nestjs");
  const nodeGate = productGateScript("node");
  assert.match(nextGate, /width: 360/);
  assert.match(nextGate, /next.config/);
  assert.match(nextGate, /placeholder or internal wording/);
  assert.match(nextGate, /docker build/);
  assert.match(nextGate, /--require-docker/);
  assert.match(nextGate, /tsc --noEmit/);
  assert.match(nestGate, /docker build/);
  assert.match(nestGate, /nest-cli.json/);
  assert.match(nestGate, /OpenAPI document or DTO schema/);
  assert.match(nestGate, /API integration tests/);
  assert.doesNotMatch(nodeGate, /nest-cli.json/);
  assert.doesNotMatch(nodeGate, /width: 360/);
  const root = temp("trio-179-detect-");
  try {
    writeFileSync(join(root, "next.config.js"), "module.exports = {};\n");
    assert.equal(detectStackId(root), "nextjs");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("generated Next.js and NestJS product gates pass on scaffolded repos", () => {
  const root = temp("trio-179-gates-");
  try {
    generateDual(root);
    for (const name of ["web", "api"]) {
      const checkout = join(root, "products", name);
      attachProductGate(checkout);
      installProduct(checkout);
      const ran = runGate(checkout);
      assert.equal(ran.status, 0, `${name}\n${ran.stdout}\n${ran.stderr}`);
      assert.match(`${ran.stdout}\n${ran.stderr}`, /trio-product-gate: ok/);
      if (name === "web") {
        const again = runGate(checkout);
        assert.equal(again.status, 0, `web second gate\n${again.stdout}\n${again.stderr}`);
        assert.match(`${again.stdout}\n${again.stderr}`, /trio-product-gate: ok/);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a TypeScript error in app/page.tsx makes the Next.js product gate exit non-zero", () => {
  const root = temp("trio-179-next-ts-");
  try {
    generateDual(root);
    const checkout = join(root, "products/web");
    installProduct(checkout);
    const page = join(checkout, "apps/web/app/page.tsx");
    writeFileSync(page, `${readFileSync(page, "utf8")}\nconst broken: string = 1;\n`);
    const ran = runGate(checkout);
    assert.notEqual(ran.status, 0, `${ran.stdout}\n${ran.stderr}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a TypeScript error in src/items.controller.ts makes the NestJS product gate exit non-zero", () => {
  const root = temp("trio-179-nest-ts-");
  try {
    generateDual(root);
    const checkout = join(root, "products/api");
    installProduct(checkout);
    const controller = join(checkout, "apps/api/src/items.controller.ts");
    writeFileSync(controller, `${readFileSync(controller, "utf8")}\nconst broken: string = 1;\n`);
    const ran = runGate(checkout);
    assert.notEqual(ran.status, 0, `${ran.stdout}\n${ran.stderr}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("no-op process.exit(0) typecheck scripts fail the product gate", () => {
  const root = temp("trio-179-stub-");
  try {
    generateDual(root);
    const checkout = join(root, "products/web");
    const pkgPath = join(checkout, "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts: Record<string, string> };
    pkg.scripts.typecheck = 'node -e "process.exit(0)"';
    writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
    const ran = runGate(checkout);
    assert.notEqual(ran.status, 0);
    assert.match(`${ran.stdout}\n${ran.stderr}`, /no-op stub/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Next.js frontend renders live NestJS items and accepts POST /items", async () => {
  const root = temp("trio-179-live-");
  const children: Array<ReturnType<typeof spawn>> = [];
  try {
    generateDual(root);
    const web = join(root, "products/web");
    const api = join(root, "products/api");
    installProduct(web);
    installProduct(api);
    const builtApi = spawnSync("npm", ["run", "build"], { cwd: api, encoding: "utf8", timeout: 120_000, env: gateEnv() });
    assert.equal(builtApi.status, 0, `${builtApi.stdout}\n${builtApi.stderr}`);
    const builtWeb = spawnSync("npm", ["run", "build"], { cwd: web, encoding: "utf8", timeout: 180_000, env: gateEnv() });
    assert.equal(builtWeb.status, 0, `${builtWeb.stdout}\n${builtWeb.stderr}`);
    const apiPort = await freePort();
    const webPort = await freePort();
    const apiChild = spawn("npm", ["start"], {
      cwd: api,
      env: { ...gateEnv(), PORT: String(apiPort) },
      stdio: "ignore",
      detached: true,
    });
    children.push(apiChild);
    assert.equal(await waitForHttp(`http://127.0.0.1:${apiPort}/health`, 30_000), 200);
    const webChild = spawn("npm", ["start"], {
      cwd: web,
      env: { ...gateEnv(), PORT: String(webPort), API_BASE_URL: `http://127.0.0.1:${apiPort}` },
      stdio: "ignore",
      detached: true,
    });
    children.push(webChild);
    assert.equal(await waitForHttp(`http://127.0.0.1:${webPort}/`, 30_000), 200);
    const home = await fetch(`http://127.0.0.1:${webPort}/`);
    const html = await home.text();
    assert.equal(html.includes("Your product, ready for customers"), true);
    assert.equal(html.includes("Live data from the backend"), false);
    const initial = await fetch(`http://127.0.0.1:${webPort}/items`);
    const initialBody = (await initial.json()) as { items: Array<{ name: string }> };
    assert.equal(initialBody.items.some((item) => item.name === "Sample"), true);
    const created = await fetch(`http://127.0.0.1:${webPort}/items`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Live" }),
      redirect: "manual",
    });
    assert.equal(created.status === 303 || created.status === 302 || created.status === 200, true);
    const listed = await fetch(`http://127.0.0.1:${apiPort}/items`);
    const body = (await listed.json()) as { items: Array<{ name: string }> };
    assert.equal(body.items.some((item) => item.name === "Live"), true);
    const refreshed = await fetch(`http://127.0.0.1:${webPort}/items`);
    const refreshedBody = (await refreshed.json()) as { items: Array<{ name: string }> };
    assert.equal(refreshedBody.items.some((item) => item.name === "Live"), true);
  } finally {
    for (const child of children) stopChild(child);
    rmSync(root, { recursive: true, force: true });
  }
});

test("product gate fails docker build when the image cannot be built", () => {
  const docker = spawnSync("docker", ["info"], { encoding: "utf8" });
  if (docker.status !== 0) {
    assert.fail("Fix: Docker is required for the product gate docker build case.");
  }
  const checkout = temp("trio-179-docker-fail-");
  try {
    writeFileSync(join(checkout, "package.json"), `${JSON.stringify({ scripts: { test: "node --test", start: "node server.js" }, devDependencies: { "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" } }, null, 2)}\n`);
    writeFileSync(
      join(checkout, "server.js"),
      `const { createServer } = require("node:http");
function start() {
  const port = Number(process.env.PORT || 3000);
  createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (req.url === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html lang=\\"en\\"><head><meta name=\\"viewport\\" content=\\"width=device-width, initial-scale=1\\"><title>Product</title></head><body><main><h1>Product</h1><button type=\\"button\\">Continue</button></main></body></html>");
  }).listen(port, "0.0.0.0");
}
if (require.main === module) start();
module.exports = { start };
`,
    );
    mkdirSync(join(checkout, "tests"), { recursive: true });
    writeFileSync(
      join(checkout, "tests/health.test.js"),
      `const assert = require("node:assert/strict");
const { test } = require("node:test");
test("health payload is ok", () => {
  assert.equal(JSON.stringify({ status: "ok" }), '{"status":"ok"}');
});
`,
    );
    writeFileSync(
      join(checkout, "Dockerfile"),
      'FROM trio-missing-image-5303:never\nUSER node\nHEALTHCHECK CMD true\nCMD ["node", "server.js"]\n',
    );
    attachProductGate(checkout, "node");
    const ran = runGate(checkout);
    assert.notEqual(ran.status, 0);
    assert.match(`${ran.stdout}\n${ran.stderr}`, /docker build failed/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("product gate fails loudly when Docker is required and missing", () => {
  const checkout = temp("trio-179-docker-missing-");
  const bin = pathWithoutDocker();
  try {
    writeFileSync(join(checkout, "package.json"), `${JSON.stringify({ scripts: { test: "node --test", start: "node server.js" }, devDependencies: { "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" } }, null, 2)}\n`);
    writeFileSync(
      join(checkout, "server.js"),
      `const { createServer } = require("node:http");
function start() {
  const port = Number(process.env.PORT || 3000);
  createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (req.url === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html lang=\\"en\\"><head><meta name=\\"viewport\\" content=\\"width=device-width, initial-scale=1\\"><title>Product</title></head><body><main><h1>Product</h1><button type=\\"button\\">Continue</button></main></body></html>");
  }).listen(port, "0.0.0.0");
}
if (require.main === module) start();
module.exports = { start };
`,
    );
    mkdirSync(join(checkout, "tests"), { recursive: true });
    writeFileSync(
      join(checkout, "tests/health.test.js"),
      `const assert = require("node:assert/strict");
const { test } = require("node:test");
test("health payload is ok", () => {
  assert.equal(JSON.stringify({ status: "ok" }), '{"status":"ok"}');
});
`,
    );
    writeFileSync(
      join(checkout, "Dockerfile"),
      'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nUSER node\nHEALTHCHECK CMD true\nCMD ["node", "server.js"]\n',
    );
    attachProductGate(checkout, "node");
    const required = runGate(checkout, { CI: "true", PATH: bin }, ["--require-docker"]);
    assert.notEqual(required.status, 0);
    assert.match(`${required.stdout}\n${required.stderr}`, /Docker is required/);
    const skipped = runGate(checkout, { CI: "", PATH: `${bin}:${process.env.PATH ?? dirname(whichBin("docker"))}` });
    assert.equal(skipped.status, 0, `${skipped.stdout}\n${skipped.stderr}`);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});

test("NestJS routes and DTOs become ApiContract nodes that supersede and reach frontend squads", () => {
  const dataDir = temp("trio-179-mem-");
  const backend = temp("trio-179-api-");
  const memory = openWorkspaceMemory({ dataDir });
  try {
    mkdirSync(join(backend, "src"), { recursive: true });
    writeFileSync(
      join(backend, "src/items.controller.ts"),
      `@Controller("items")\nexport class ItemsController {\n  @Get()\n  list() { return { items: [] }; }\n}\n`,
    );
    writeFileSync(join(backend, "src/items.dto.ts"), `export class ItemDto {\n  id!: string;\n  name!: string;\n}\n`);
    writeFileSync(
      join(backend, "openapi.json"),
      JSON.stringify({ paths: { "/items": { get: {} }, "/health": { get: {} } } }),
    );
    const extracted = extractApiContracts(backend);
    assert.equal(extracted.some((item) => item.title === "GET /items"), true);
    const first = recordApiContracts(memory, { root: backend, team: "api" });
    assert.equal(first.written > 0, true);
    refreshRepoMemory(memory, {
      team: "api",
      targetRoot: backend,
      targetRepos: [{ name: "api", repo: "example/api", defaultBranch: "main", role: "backend", stack: "nestjs" }],
    });
    writeFileSync(
      join(backend, "src/items.controller.ts"),
      `@Controller("items")\nexport class ItemsController {\n  @Get()\n  list() { return { items: [{ id: "1" }] }; }\n  @Post()\n  create() { return { id: "2" }; }\n}\n`,
    );
    recordApiContracts(memory, { root: backend, team: "api" });
    const active = activeApiContracts(memory);
    assert.equal(active.some((node) => node.title === "POST /items" && node.status === "active"), true);
    const superseded = memory.listNodes({ status: "superseded", type: "ApiContract", pageSize: 50 }).items;
    assert.equal(superseded.length >= 1, true);
    const prompt = apiContractPrompt(memory);
    assert.match(prompt, /GET \/items/);
    assert.match(prompt, /POST \/items/);
    const frontendView = memory.listNodes({ status: "active", type: "ApiContract", pageSize: 50 }).items;
    assert.equal(frontendView.length > 0, true);
  } finally {
    memory.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(backend, { recursive: true, force: true });
  }
});

test("frontend engineer prompt includes Next.js adapter guidance and active ApiContract nodes", async () => {
  const checkout = temp("trio-179-front-");
  const prompts: string[] = [];
  const provider: ModelProvider = {
    id: "openai-compatible",
    modelId: "stub-engineer",
    async complete(request) {
      prompts.push(request.message);
      return `SUMMARY: Keep the Next.js home page.\nTEST_COMMAND: npm test\nDOCKERFILE_PATH: Dockerfile\n\n<<<FILE: app/page.tsx>>>\nexport default function Page(){return null}\n<<<END_FILE>>>\n`;
    },
  };
  try {
    writeFileSync(join(checkout, "next.config.js"), "module.exports = {};\n");
    writeFileSync(
      join(checkout, "package.json"),
      `${JSON.stringify({ scripts: { test: "node --test", start: "node server.js" }, devDependencies: { "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" } }, null, 2)}\n`,
    );
    await generateProduct({
      checkout,
      team: "web",
      title: "Show live items",
      provider,
      stack: "nextjs",
      contracts: "Active ApiContract nodes:\n- GET /items: {\"method\":\"GET\",\"path\":\"/items\"}",
    });
    const prompt = prompts[0] ?? "";
    assert.match(prompt, /Next.js TypeScript frontend/);
    assert.match(prompt, /360px, 390px, and 1280px/);
    assert.match(prompt, /GET \/items/);
    assert.match(prompt, /one primary focal action/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("quality-assurance prompt uses the Next.js adapter quality bar", async () => {
  const dataDir = temp("trio-179-qa-");
  const store = openTeamStore({ team: "web", dataDir });
  const seen: string[] = [];
  try {
    await handleChat(
      {
        team: "web",
        store,
        targetRepos: [{ name: "web", repo: "example/web", defaultBranch: "main", role: "frontend", stack: "nextjs" }],
        provider: {
          id: "openai-compatible",
          modelId: "stub-qa",
          async complete(request) {
            seen.push(request.message);
            return JSON.stringify({ reply: "The Next.js screens meet the quality bar.", options: [] });
          },
        },
        dataDir,
      },
      "quality-assurance",
      "Check the home page on a phone.",
    );
    const prompt = seen[0] ?? "";
    assert.match(prompt, /Playwright at 360px, 390px, and 1280px/);
    assert.match(prompt, /one primary action/);
    assert.match(prompt, /Active ApiContract nodes/);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("role_models select Bedrock chat and engineer models", () => {
  const previous = {
    TRIO_PROVIDER: process.env.TRIO_PROVIDER,
    TRIO_MODEL: process.env.TRIO_MODEL,
    TRIO_MODELS: process.env.TRIO_MODELS,
    AWS_REGION: process.env.AWS_REGION,
  };
  try {
    process.env.TRIO_PROVIDER = "bedrock";
    process.env.AWS_REGION = "ap-southeast-2";
    process.env.TRIO_MODELS = "openai.gpt-oss-20b-1:0,amazon.nova-lite-v1:0";
    delete process.env.TRIO_MODEL;
    const chat = createWorkspaceProvider("openai.gpt-oss-20b-1:0");
    const engineer = createWorkspaceProvider("amazon.nova-lite-v1:0");
    assert.equal(chat?.modelId, "openai.gpt-oss-20b-1:0");
    assert.equal(engineer?.modelId, "amazon.nova-lite-v1:0");
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("resolveTargetRoot prefers a configured product path", () => {
  const root = temp("trio-179-root-");
  try {
    mkdirSync(join(root, "products/web"), { recursive: true });
    const resolved = resolveTargetRoot(
      "web",
      [{ name: "web", repo: "example/web", defaultBranch: "main", path: "products/web", role: "frontend", stack: "nextjs" }],
      root,
    );
    assert.equal(resolved, join(root, "products/web"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

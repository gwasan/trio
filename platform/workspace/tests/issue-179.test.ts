import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

function temp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function gateEnv(): NodeJS.ProcessEnv {
  return { ...process.env, NODE_PATH: join(process.cwd(), "node_modules") };
}

test("single-repo trio.config.yaml stays backward compatible", () => {
  const parsed = parseProductWorkspace("app: demo\nteams:\n  - lookup\nmodels:\n  - openai.gpt-oss-20b-1:0\n");
  assert.deepEqual(parsed.products, []);
  assert.deepEqual(parsed.models, ["openai.gpt-oss-20b-1:0"]);
  const root = temp("trio-179-single-");
  try {
    writeFileSync(join(root, "trio.config.yaml"), "app: demo\nteams:\n  - lookup\n");
    mkdirSync(join(root, "config/teams/lookup"), { recursive: true });
    writeFileSync(
      join(root, "config/teams/lookup/team.yaml"),
      "team: lookup\nextra_checks: []\ntools: []\ntargetRepos:\n  - name: shop\n    repo: example/shop\n    defaultBranch: main\n",
    );
    const repos = loadTargetRepos(root, "lookup");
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
    assert.equal(readFileSync(join(root, "products/web/next.config.js"), "utf8").includes("reactStrictMode"), true);
    assert.equal(readFileSync(join(root, "products/api/nest-cli.json"), "utf8").includes("sourceRoot"), true);
    assert.equal(readFileSync(join(root, "products/web/scripts/trio-product-gate.mjs"), "utf8").includes("360"), true);
    assert.equal(readFileSync(join(root, "products/api/scripts/trio-product-gate.mjs"), "utf8").includes("nest-cli.json"), true);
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
    for (const name of ["web", "api"]) {
      const checkout = join(root, "products", name);
      attachProductGate(checkout);
      const ran = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], {
        cwd: checkout,
        encoding: "utf8",
        timeout: 60_000,
        env: gateEnv(),
      });
      assert.equal(ran.status, 0, `${name}\n${ran.stdout}\n${ran.stderr}`);
      assert.match(`${ran.stdout}\n${ran.stderr}`, /trio-product-gate: ok/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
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
      `${JSON.stringify({ scripts: { test: "node --test", start: "node server.js" } }, null, 2)}\n`,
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

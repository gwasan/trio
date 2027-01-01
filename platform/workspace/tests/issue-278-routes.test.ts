import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { attachProductGate } from "../src/product-gate.ts";
import { linkBrowserCheckers } from "./fixture-browser-checkers.ts";
import { prepareSiblingContracts, siblingContractProblems } from "../src/sibling-contracts.ts";

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=seed", "-c", "user.email=seed@localhost", ...args], { cwd, encoding: "utf8" }).trim();
const write = (dir: string, name: string, text: string): void => {
  mkdirSync(join(dir, name, ".."), { recursive: true });
  writeFileSync(join(dir, name), text);
};
const lines = (...items: string[]): string => items.join("\n") + "\n";

const controller = lines(
  'import { Body, Controller, Get, Post } from "@nestjs/common";',
  "class Product { id!: string; title!: string; }",
  "class ProductList { count!: number; products!: Product[]; }",
  "class CreateProduct { name!: string; }",
  "class Summary { status!: string; advice!: string; }",
  '@Controller("api/v1")',
  "export class AcmeController {",
  '  @Get("products")',
  "  products(): ProductList { return { count: 0, products: [] }; }",
  '  @Get("summary")',
  '  summary(): Summary { return { status: "ok", advice: "none" }; }',
  '  @Post("products")',
  '  create(@Body() body: CreateProduct): Product { return { id: "1", title: body.name }; }',
  "}",
  '@Controller("catalog")',
  "export class CatalogController {",
  "  @Get()",
  '  list() { return [{ id: "1", title: "First" }]; }',
  "  @Post()",
  '  create(@Body() body: CreateProduct) { return { id: "2", title: body.name }; }',
  "}",
);

const proxy = (target: string, method = "GET"): string => lines(
  "export async function " + method + "() {",
  '  const response = await fetch("http://127.0.0.1:3001' + target + '"' + (method === "GET" ? "" : ', { method: "' + method + '" }') + ");",
  "  const data = await response.json();",
  "  return Response.json(data);",
  "}",
);

function client(url: string, usage: string[], declaration: string[] = []): string {
  return lines(
    '"use client";',
    ...declaration,
    "export default function Client() {",
    "  const [value, setValue] = useState(null);",
    "  const load = async () => {",
    '    const response = await fetch("' + url + '");',
    "    const data = await response.json();",
    "    setValue(data);",
    "  };",
    ...usage,
    "  return load;",
    "}",
  );
}

type Pair = { root: string; web: string; api: string };

function run(files: Record<string, string>, side: "web" | "api", check: (result: { status: number | null; out: string; problems: string[]; pair: Pair }) => void): void {
  const root = mkdtempSync(join(tmpdir(), "trio-278-routes-"));
  const web = join(root, "products", "web");
  const api = join(root, "products", "api");
  try {
    mkdirSync(web, { recursive: true });
    mkdirSync(api, { recursive: true });
    write(api, "package.json", JSON.stringify({ name: "acme-api", scripts: { test: "node --test tests/health.test.js", start: "node server.js" } }) + "\n");
    write(api, "openapi.json", JSON.stringify({ openapi: "3.0.3", info: { title: "Acme API", version: "1.0.0" }, paths: {
      "/api/v1/products": { get: { responses: { "200": { description: "Products" } } }, post: { responses: { "201": { description: "Created" } } } },
      "/api/v1/summary": { get: { responses: { "200": { description: "Summary" } } } },
    } }) + "\n");
    write(api, "src/acme.controller.ts", controller);
    write(web, "package.json", JSON.stringify({ name: "acme-web", scripts: { test: "node --test tests/health.test.js", start: "node server.js" } }) + "\n");
    for (const [name, content] of Object.entries(files)) write(web, name, content);
    const target = side === "web" ? web : api;
    const other = side === "web" ? api : web;
    write(target, "server.js", lines(
      'const { createServer } = require("node:http");',
      "function start() {",
      '  createServer((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ status: "ok" })); }).listen(Number(process.env.PORT || 3000), "0.0.0.0");',
      "}",
      "if (require.main === module) start();",
      "module.exports = { start };",
    ));
    write(target, "tests/health.test.js", lines('const { test } = require("node:test");', 'const assert = require("node:assert/strict");', 'test("starts", () => { assert.equal(typeof require("../server.js").start, "function"); });'));
    write(target, "Dockerfile", lines("FROM node:22-alpine", "WORKDIR /app", "COPY . .", "EXPOSE 3000", "USER node", "HEALTHCHECK CMD true", 'CMD ["node", "server.js"]'));
    if (side === "web") {
      const names = new Set<string>();
      for (const [name, content] of Object.entries(files)) {
        const declared = [...content.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1] ?? "");
        const exported = [...content.matchAll(/export\s+(?:async\s+)?(?:default\s+)?(?:function|const)\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1] ?? "");
        for (const n of [...declared, ...exported]) names.add(n);
        if (declared.length > 0) write(web, name, content + "const registeredHandlers = [" + [...new Set(declared)].join(", ") + "];\nconsole.log(registeredHandlers);\n");
      }
      if (names.size > 0) write(web, "consumer.js", "console.log(typeof " + [...names].join(", typeof ") + ");\n");
    }
    if (side === "api") write(api, "src/app.ts", "const controllers = [AcmeController, CatalogController];\nconsole.log(controllers);\n");
    attachProductGate(target, "node");
    linkBrowserCheckers(target);
    git(target, "init", "-q", "-b", "main");
    git(target, "add", "-A");
    git(target, "commit", "-q", "-m", "seed");
    git(target, "checkout", "-q", "-b", "trio/feature");
    prepareSiblingContracts(target);
    write(target, "change.txt", "Acme change\n");
    git(target, "add", "-A");
    git(target, "commit", "-q", "-m", "change");
    const ran = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], { cwd: target, encoding: "utf8", timeout: 120000, env: { ...process.env, NODE_PATH: join(process.cwd(), "node_modules") } });
    check({ status: ran.status, out: String(ran.stdout ?? "") + "\n" + String(ran.stderr ?? ""), problems: siblingContractProblems(target), pair: { root, web, api } });
    assert.equal(readFileSync(join(api, "src/acme.controller.ts"), "utf8"), controller);
    if (side === "web") assert.equal(spawnSync("test", ["-e", join(other, ".trio")]).status, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const matchingSummary = client("/api/v1/summary", [
  "  const status = value?.status;",
  "  const heading = <h1>Summary. Try again.</h1>;",
  '  const note = "value.missing";',
]);

test("#278 the gate follows frontend app router and pages router proxies to the backend", () => {
  const files = {
    "app/api/summary/route.ts": proxy("/api/v1/summary"),
    "app/summary/client.tsx": client("/api/summary", ["  const status = value?.status;"]),
    "pages/api/catalog.ts": lines(
      "export default async function handler(req, res) {",
      '  const response = await fetch("http://127.0.0.1:3001/catalog");',
      "  res.json(await response.json());",
      "}",
    ),
    "app/catalog/client.tsx": client("/api/catalog", ["  const rows = value.map((row) => row.title);"]),
    "app/api/local/route.ts": lines("export async function GET() {", '  return Response.json({ local: true });', "}"),
    "app/local/client.tsx": client("/api/local", ["  const local = value.local;"]),
  };
  for (const side of ["web", "api"] as const) {
    run(files, side, ({ status, out, problems }) => {
      assert.deepEqual(problems, []);
      assert.equal(status, 0, out);
    });
  }
});

test("#278 the gate uses backend code routes missing from openapi.json and names the side missing an unknown route", () => {
  run({
    "lib/catalog.js": lines(
      "export const listCatalog = async () => {",
      '  const response = await fetch("http://127.0.0.1:3001/catalog");',
      "  const body = await response.json();",
      "  return body.map((item) => item.title);",
      "};",
      "export const createCatalog = async () => {",
      '  const response = await fetch("http://127.0.0.1:3001/catalog", { method: "POST", body: JSON.stringify({ name: "Acme" }) });',
      "  return response.json();",
      "};",
    ),
  }, "web", ({ status, out, problems }) => {
    assert.deepEqual(problems, []);
    assert.equal(status, 0, out);
  });
  const unknown = { "app/unknown/client.tsx": client("/api/v1/unknown", ["  const status = value.status;"]) };
  run(unknown, "web", ({ status, out }) => {
    assert.notEqual(status, 0, out);
    assert.match(out, /neither the api backend code nor its openapi\.json has a route for \/api\/v1\/unknown\. The frontend calls a route the backend does not serve/);
  });
  run(unknown, "api", ({ status, out }) => {
    assert.notEqual(status, 0, out);
    assert.match(out, /neither this backend code nor its openapi\.json has a route for \/api\/v1\/unknown/);
    assert.match(out, /The backend is missing GET \/api\/v1\/unknown, which the frontend calls/);
  });
  const direct = { "app/direct/client.ts": 'export const request = () => fetch("/api/v1/missing");\n' };
  run(direct, "web", ({ status, out }) => {
    assert.notEqual(status, 0, out);
    assert.match(out, /neither the api backend code nor its openapi\.json has a route for \/api\/v1\/missing\. The frontend calls a route the backend does not serve/);
  });
  run(direct, "api", ({ status, out }) => {
    assert.notEqual(status, 0, out);
    assert.match(out, /neither this backend code nor its openapi\.json has a route for \/api\/v1\/missing/);
    assert.match(out, /The backend is missing GET \/api\/v1\/missing, which the frontend calls/);
  });
});

test("#278 the gate infers response shapes and follows React state, stored arrays, and list usage", () => {
  const files = {
    "app/api/products/route.ts": proxy("/api/v1/products"),
    "app/products/client.tsx": client("/api/products", [
      "  const copy = [...value];",
      "  const shown = copy.map((item) => item.name + item.title);",
    ]),
    "app/summary/client.tsx": client("/api/v1/summary", [
      "  const advice = value.advice.map((step) => step);",
      "  const score = value.score;",
      "  const text = <p>Read the summary. Try again.</p>;",
    ]),
  };
  for (const side of ["web", "api"] as const) {
    run(files, side, ({ status, out, problems }) => {
      assert.notEqual(status, 0, out);
      assert.match(out, /GET \/api\/v1\/products \(via its own route \/api\/products\) reads the response as an array, but .* response for GET \/api\/v1\/products is an object with count, products\. Read the list field products\./);
      assert.match(out, /reads item fields name, but items in products .* have id, title/);
      assert.match(out, /reads response field advice as a list, but .* returns advice as a string/);
      assert.match(out, /reads response field score, but .* response for GET \/api\/v1\/summary has status, advice/);
      assert.equal(problems.some((problem) => /Try|missing|commented/.test(problem)), false, problems.join("\n"));
    });
  }
});

test("#278 the gate compares declared frontend response types with backend field types", () => {
  run({
    "app/summary/client.tsx": lines(
      "interface SummaryView {",
      "  status: string;",
      "  advice: string[];",
      "}",
      "export default function Client() {",
      "  const [summary, setSummary] = useState<SummaryView | null>(null);",
      "  const load = async () => {",
      '    const response = await fetch("/api/v1/summary");',
      "    const data = await response.json();",
      "    setSummary(data);",
      "  };",
      "  return summary;",
      "}",
    ),
    "app/other/client.tsx": lines(
      "type OtherView = { status: number };",
      "export const loadOther = async () => {",
      '  const response = await fetch("/api/v1/summary");',
      "  return (await response.json()) as OtherView;",
      "};",
    ),
  }, "web", ({ status, out }) => {
    assert.notEqual(status, 0, out);
    assert.match(out, /declares response field advice as array, but .* returns advice as string/);
    assert.match(out, /declares response field status as number, but .* returns status as string/);
  });
  run({ "app/summary/client.tsx": matchingSummary }, "web", ({ status, out, problems }) => {
    assert.deepEqual(problems, []);
    assert.equal(status, 0, out);
  });
});

test("#278 ignores third-party absolute URLs while still checking relative, loopback, and base-URL calls", () => {
  const externalOnly = {
    "app/weather/client.tsx": lines(
      '"use client";',
      "export default function WeatherClient() {",
      "  const load = async () => {",
      '    const response = await fetch("https://api.weather.example.com/v1/forecast?lat=1&lon=2");',
      "    return response.json();",
      "  };",
      "  return load;",
      "}",
    ),
  };
  for (const side of ["web", "api"] as const) {
    run(externalOnly, side, ({ status, out, problems }) => {
      assert.deepEqual(problems, []);
      assert.equal(status, 0, out);
    });
  }
  const envBase = {
    "app/env/client.ts": "export const loadEnv = () => fetch(" + String.fromCharCode(96) + "$" + "{process.env.API_BASE_URL}/api/v1/missing-env" + String.fromCharCode(96) + ");\n",
  };
  run(envBase, "web", ({ status, out }) => {
    assert.notEqual(status, 0, out);
    assert.match(out, /neither the api backend code nor its openapi\.json has a route for \/api\/v1\/missing-env/);
  });
});

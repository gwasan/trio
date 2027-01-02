import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { generateProduct } from "../src/generate.ts";
import { spawnSync } from "node:child_process";

import { attachProductGate, bootProductHttp, generatedTestProblems, productDockerfileProblems } from "../src/product-gate.ts";
import "./fixture-browser-checkers.ts";

function stubProvider(script: (message: string) => string): ModelProvider {
  return {
    id: "openai-compatible",
    modelId: "stub-engineer",
    async complete(request) {
      return script(request.message);
    },
  };
}

const passingServer = `const { createServer } = require("node:http");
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
    res.end("<!doctype html><html lang=\\"en\\"><head><meta name=\\"viewport\\" content=\\"width=device-width, initial-scale=1\\"><title>lookup</title></head><body><main><h1>Lookup</h1></main></body></html>");
  }).listen(port, "0.0.0.0");
}
if (require.main === module) start();
module.exports = { start };
`;

const passingTest = `const assert = require("node:assert/strict");
const { describe, before, after, test } = require("node:test");
const { createServer } = require("node:http");
describe("lookup http", () => {
  let server;
  let port;
  before(async () => {
    server = createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", path: req.url }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = server.address().port;
  });
  after(() => server.close());
  test("ephemeral port is bound", () => {
    assert.equal(port > 0, true);
  });
});
`;

function passingFiles(overrides: Record<string, string> = {}): { path: string; content: string }[] {
  const files: Record<string, string> = {
    "package.json": `${JSON.stringify({ scripts: { test: "node --test", start: "node server.js", gate: "npm test" }, devDependencies: { "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" } }, null, 2)}\n`,
    "server.js": passingServer,
    "tests/health.test.js": passingTest,
    Dockerfile: "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nEXPOSE 3000\nUSER node\nHEALTHCHECK CMD true\nCMD [\"node\", \"server.js\"]\n",
    ...overrides,
  };
  return Object.entries(files).map(([path, content]) => ({ path, content }));
}

function passingManifest(files = passingFiles()): string {
  return JSON.stringify({
    files,
    summary: "Add a lookup HTTP service with tests and a Dockerfile.",
    testCommand: "npm test",
    dockerfilePath: "Dockerfile",
  });
}

test("engineer prompt requires node:test, ephemeral ports, and a valid Dockerfile on attempt 1", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-shift-prompt-"));
  const prompts: string[] = [];
  try {
    const result = await generateProduct({
      checkout,
      team: "team-a",
      title: "Add a lookup health service",
      provider: stubProvider((message) => {
        prompts.push(message);
        return passingManifest();
      }),
    });
    assert.equal(result.ok, true, result.detail);
    const prompt = prompts[0] ?? "";
    assert.match(prompt, /node:test/);
    assert.match(prompt, /beforeAll/);
    assert.match(prompt, /listen\(0\)/);
    assert.match(prompt, /3000/);
    assert.match(prompt, /8080/);
    assert.match(prompt, /CMD/);
    assert.match(prompt, /ENTRYPOINT/);
    assert.match(prompt, /GET \/health/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("generated tests that hardcode port 3000 fail the deterministic pre-flight", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-shift-port-"));
  try {
    mkdirSync(join(checkout, "tests"), { recursive: true });
    writeFileSync(
      join(checkout, "tests/health.test.js"),
      `const { test } = require("node:test");
test("hits 3000", () => fetch("http://127.0.0.1:3000/health"));
`,
    );
    const problems = generatedTestProblems(checkout);
    assert.equal(problems.some((line) => /3000/.test(line)), true);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("Jest beforeAll in generated tests fails the deterministic pre-flight", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-shift-jest-"));
  try {
    mkdirSync(join(checkout, "tests"), { recursive: true });
    writeFileSync(
      join(checkout, "tests/health.test.js"),
      `beforeAll(() => {});\ntest("ok", () => {});\n`,
    );
    const problems = generatedTestProblems(checkout);
    assert.equal(problems.some((line) => /beforeAll|node:test/.test(line)), true);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("ESM import in a CommonJS test file fails the deterministic pre-flight", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-shift-esm-"));
  try {
    mkdirSync(join(checkout, "tests"), { recursive: true });
    writeFileSync(join(checkout, "package.json"), `${JSON.stringify({ scripts: { test: "node --test" } })}\n`);
    writeFileSync(
      join(checkout, "tests/server.test.js"),
      `import { test } from "node:test";
import { start } from "../server.js";
test("loads", () => start);
`,
    );
    const problems = generatedTestProblems(checkout);
    assert.equal(
      problems.some((line) => line.includes(`Fix: tests/server.test.js uses ESM import without "type": "module" in package.json; use CommonJS require(...) instead.`)),
      true,
    );
    writeFileSync(join(checkout, "package.json"), `${JSON.stringify({ type: "module", scripts: { test: "node --test" } })}\n`);
    assert.equal(
      generatedTestProblems(checkout).some((line) => line.includes("uses ESM import")),
      false,
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("a Dockerfile without CMD or ENTRYPOINT fails deterministic validation", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-shift-docker-"));
  try {
    writeFileSync(join(checkout, "Dockerfile"), "FROM node:22-alpine\nWORKDIR /app\n");
    const problems = productDockerfileProblems(checkout, "Dockerfile");
    assert.equal(problems.length > 0, true);
    writeFileSync(join(checkout, "Dockerfile"), "FROM node:22-alpine\nUSER node\nHEALTHCHECK CMD true\nCMD [\"node\", \"server.js\"]\n");
    assert.deepEqual(productDockerfileProblems(checkout, "Dockerfile"), []);
    writeFileSync(join(checkout, "Dockerfile"), "FROM node:22-alpine\nCOPY package.json.\nCOPY..\nCMD [\"node\", \"server.js\"]\n");
    const copyProblems = productDockerfileProblems(checkout, "Dockerfile");
    assert.equal(
      copyProblems.some((line) => line.includes(`Fix: Dockerfile COPY/ADD instruction needs at least two space-separated paths, e.g. "COPY package.json ." or "COPY . .".`)),
      true,
    );
    writeFileSync(join(checkout, "Dockerfile"), "FROM node:22-alpine\nCOPY package.json .\nCOPY [\"server.js\", \".\"]\nUSER node\nHEALTHCHECK CMD true\nCMD [\"node\", \"server.js\"]\n");
    assert.deepEqual(productDockerfileProblems(checkout, "Dockerfile"), []);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("generateProduct refuses hardcoded ports, Jest hooks, and a missing Dockerfile CMD", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-shift-refuse-"));
  try {
    const ported = await generateProduct({
      checkout,
      team: "team-a",
      title: "Add a lookup health service",
      provider: stubProvider(() =>
        passingManifest(
          passingFiles({
            "tests/health.test.js": `const { test } = require("node:test");
test("hardcoded", () => fetch("http://127.0.0.1:3000/"));
`,
          }),
        ),
      ),
    });
    assert.equal(ported.ok, false);
    assert.match(ported.detail, /3000/);

    const jested = await generateProduct({
      checkout,
      team: "team-a",
      title: "Add a lookup health service",
      provider: stubProvider(() =>
        passingManifest(
          passingFiles({
            "tests/health.test.js": `beforeAll(() => {});\n`,
          }),
        ),
      ),
    });
    assert.equal(jested.ok, false);
    assert.match(jested.detail, /beforeAll|node:test/);

    const docker = await generateProduct({
      checkout,
      team: "team-a",
      title: "Add a lookup health service",
      provider: stubProvider(() =>
        passingManifest(
          passingFiles({
            Dockerfile: "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\n",
          }),
        ),
      ),
    });
    assert.equal(docker.ok, false);
    assert.match(docker.detail, /Dockerfile|CMD|ENTRYPOINT/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("generateProduct runs npm test, boots GET / and GET /health, and attaches the product gate", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-shift-boot-"));
  try {
    const result = await generateProduct({
      checkout,
      team: "team-a",
      title: "Add a lookup health service",
      provider: stubProvider(() => passingManifest()),
    });
    assert.equal(result.ok, true, result.detail);
    assert.equal(existsSync(join(checkout, ".github/workflows/trio-product-gate.yml")), true);
    assert.equal(existsSync(join(checkout, "scripts/trio-product-gate.mjs")), true);
    const workflow = readFileSync(join(checkout, ".github/workflows/trio-product-gate.yml"), "utf8");
    assert.match(workflow, /npm (test|run gate)/);
    assert.match(workflow, /health/i);
    const pkg = JSON.parse(readFileSync(join(checkout, "package.json"), "utf8")) as { scripts?: { gate?: string; test?: string } };
    assert.equal(typeof pkg.scripts?.gate, "string");
    assert.match(pkg.scripts?.test ?? "", /node --test|npm test/);
    const boot = await bootProductHttp(checkout);
    assert.equal(boot.ok, true, boot.out);
    assert.match(boot.out, /GET \/ .*200|HTTP 200/);
    assert.match(boot.out, /GET \/health .*200|HTTP 200/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("generated product gate script exits 0 and does not flag itself", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-shift-gate-self-"));
  try {
    const result = await generateProduct({
      checkout,
      team: "team-a",
      title: "Add a lookup health service",
      provider: stubProvider(() => passingManifest()),
    });
    assert.equal(result.ok, true, result.detail);
    attachProductGate(checkout);
    const env = { ...process.env, NODE_PATH: join(process.cwd(), "node_modules") };
    const ran = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], {
      cwd: checkout,
      encoding: "utf8",
      timeout: 30_000,
      env,
    });
    assert.equal(ran.status, 0, `${ran.stdout}\n${ran.stderr}`);
    assert.match(`${ran.stdout}\n${ran.stderr}`, /trio-product-gate: ok/);
    const gated = spawnSync("npm", ["run", "gate"], { cwd: checkout, encoding: "utf8", timeout: 30_000, env });
    assert.equal(gated.status, 0, `${gated.stdout}\n${gated.stderr}`);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("QA cannot pass when the generated server does not answer GET /health", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-shift-nohealth-"));
  try {
    const result = await generateProduct({
      checkout,
      team: "team-a",
      title: "Add a lookup health service",
      provider: stubProvider(() =>
        passingManifest(
          passingFiles({
            "server.js": `const { createServer } = require("node:http");
function start() {
  const port = Number(process.env.PORT || 3000);
  createServer((req, res) => {
    res.writeHead(404);
    res.end("missing");
  }).listen(port, "0.0.0.0");
}
if (require.main === module) start();
module.exports = { start };
`,
          }),
        ),
      ),
    });
    assert.equal(result.ok, false);
    assert.match(result.detail, /health|HTTP|200/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

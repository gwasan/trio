import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { capTestFailure, capText, generateProduct, verifyGeneratedProduct } from "../src/generate.ts";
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

const htmlServer = `const { createServer } = require("node:http");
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
    res.end("<!doctype html><html lang=\\"en\\"><head><meta name=\\"viewport\\" content=\\"width=device-width, initial-scale=1\\"><title>Lookup</title></head><body><main><form><label for=\\"q\\">Query</label><input id=\\"q\\" name=\\"q\\"><button>Go</button></form></main></body></html>");
  }).listen(port, "0.0.0.0");
}
if (require.main === module) start();
module.exports = { start };
`;

test("verifyGeneratedProduct ignores hex colours present only in issues and still enforces title colours", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-verify-hex-scope-"));
  try {
    writeFileSync(join(checkout, "package.json"), `${JSON.stringify({ scripts: { start: "node server.js", test: "node --test" } })}\n`);
    writeFileSync(join(checkout, "server.js"), htmlServer);
    mkdirSync(join(checkout, "public"), { recursive: true });
    writeFileSync(join(checkout, "public/style.css"), "body { color: #112233; }\n");
    const ignored = await verifyGeneratedProduct({
      root: checkout,
      title: "Ship alerts with #112233",
      issues: "Lookup used #0b5cad, #173463, and #ffffff",
    });
    assert.equal(ignored.ok, true, ignored.out);
    const missingTitle = await verifyGeneratedProduct({
      root: checkout,
      title: "Ship alerts with #112233 and #abcdef",
      issues: "Lookup used #0b5cad",
    });
    assert.equal(missingTitle.ok, false);
    assert.match(missingTitle.out, /#abcdef/);
    assert.equal(missingTitle.out.includes("#0b5cad"), false);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("capTestFailure preserves the failing assertion at the tail of long output", () => {
  const passing = Array.from({ length: 80 }, (_, index) => `ok ${index + 1} passing test ${index + 1}`).join("\n");
  const assertion = "AssertionError: expected lookup-alerts-ready to equal missing-tail-marker";
  const output = `${passing}\nnot ok 81 failing assertion\n${assertion}\n`;
  const max = 400;
  const headOnly = capText(output, max);
  assert.equal(headOnly.includes(assertion), false);
  const capped = capTestFailure(output, max);
  assert.equal(capped.length <= max, true);
  assert.match(capped, /…\[truncated\]…/);
  assert.equal(capped.includes(assertion), true);
  assert.equal(capped.startsWith("ok 1 passing test 1"), true);
  assert.equal(capTestFailure("short failure", max), "short failure");
});

test("generateProduct retry prompt keeps the failing assertion at the tail of long test output", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-generate-test-tail-"));
  const prompts: string[] = [];
  try {
    const result = await generateProduct({
      checkout,
      team: "team-c",
      title: "Add an alerts health service",
      issues: "Lookup used #0b5cad",
      provider: stubProvider((message) => {
        prompts.push(message);
        if (prompts.length === 1) {
          return JSON.stringify({
            files: [
              {
                path: "package.json",
                content: `${JSON.stringify({ scripts: { test: "node --test tests/health.test.js", start: "node server.js" }, devDependencies: { "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" } }, null, 2)}\n`,
              },
              {
                path: "server.js",
                content: `const { createServer } = require("node:http");
function start() {
  const port = Number(process.env.PORT || 3000);
  createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("alerts");
  }).listen(port, "0.0.0.0");
}
if (require.main === module) start();
module.exports = { start };
`,
              },
              {
                path: "tests/health.test.js",
                content: `const assert = require("node:assert/strict");
const { test } = require("node:test");
for (let index = 0; index < 80; index += 1) {
  test("passing case " + index, () => {
    assert.equal(index, index);
  });
}
test("failing tail assertion", () => {
  assert.equal("lookup-alerts-ready", "missing-tail-marker");
});
`,
              },
              {
                path: "Dockerfile",
                content: "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nEXPOSE 3000\nUSER node\nHEALTHCHECK CMD true\nCMD [\"node\", \"server.js\"]\n",
              },
            ],
            summary: "Alerts health service with a failing tail assertion.",
            testCommand: "node --test tests/health.test.js",
            dockerfilePath: "Dockerfile",
          });
        }
        return JSON.stringify({
          files: [
            {
              path: "package.json",
              content: `${JSON.stringify({ scripts: { test: "node --test tests/health.test.js", start: "node server.js" }, devDependencies: { "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" } }, null, 2)}\n`,
            },
            {
              path: "server.js",
              content: `const { createServer } = require("node:http");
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
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("alerts");
  }).listen(port, "0.0.0.0");
}
if (require.main === module) start();
module.exports = { start };
`,
            },
            {
              path: "tests/health.test.js",
              content: `const assert = require("node:assert/strict");
const { test } = require("node:test");
test("health payload is ok", () => {
  assert.equal(JSON.stringify({ status: "ok" }), '{"status":"ok"}');
});
`,
            },
            {
              path: "Dockerfile",
              content: "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nEXPOSE 3000\nUSER node\nHEALTHCHECK CMD true\nCMD [\"node\", \"server.js\"]\n",
            },
          ],
          summary: "Repair the alerts health test.",
          testCommand: "node --test tests/health.test.js",
          dockerfilePath: "Dockerfile",
        });
      }),
    });
    assert.equal(result.ok, true, result.detail);
    assert.equal(prompts.length, 2);
    assert.match(prompts[1] ?? "", /missing-tail-marker/);
    assert.match(result.detail, /missing-tail-marker/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

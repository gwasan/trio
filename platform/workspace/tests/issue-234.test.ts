import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { generateProduct, repairHints, scaffoldManifestProblems } from "../src/generate.ts";
import "./fixture-browser-checkers.ts";

function stubProvider(script: (message: string, call: number) => string): ModelProvider {
  let calls = 0;
  return {
    id: "openai-compatible",
    modelId: "stub-engineer",
    async complete(request) {
      calls += 1;
      return script(request.message, calls);
    },
  };
}

function writeCheckoutFile(root: string, relativePath: string, content: string): void {
  const path = join(root, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

const dockerfile =
  'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nEXPOSE 3000\nUSER node\nHEALTHCHECK CMD true\nCMD ["node", "server.js"]\n';

const server = `const { createServer } = require("node:http");
function start() {
  const port = Number(process.env.PORT || 3000);
  createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("lookup");
  }).listen(port, "0.0.0.0");
}
if (require.main === module) start();
module.exports = { start };
`;

const passingTest = `const assert = require("node:assert/strict");
const { test } = require("node:test");
test("health payload is ok", () => {
  assert.equal(JSON.stringify({ status: "ok" }), '{"status":"ok"}');
});
`;

const failingTest = `const assert = require("node:assert/strict");
const { test } = require("node:test");
test("lookup page fetches /api/v1/lookup", () => {
  assert.equal(1, 2);
});
`;

function manifest(files: readonly { path: string; content: string }[], summary: string): string {
  return JSON.stringify({ files, summary, testCommand: "node --test", dockerfilePath: "Dockerfile" });
}

function packageJson(): string {
  return `${JSON.stringify({ name: "lookup", scripts: { test: "node --test", start: "node server.js" }, devDependencies: { "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" } }, null, 2)}\n`;
}

test("scaffoldManifestProblems rejects node:node-fetch before tests and accepts real built-ins", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-234-builtin-"));
  try {
    writeCheckoutFile(checkout, "package.json", packageJson());
    const bad = scaffoldManifestProblems(checkout, [
      {
        path: "tests/lookup.test.ts",
        content: 'import fetch from "node:node-fetch";\nimport { test } from "node:test";\n',
      },
    ]);
    assert.equal(
      bad.includes(
        "Fix: tests/lookup.test.ts imports non-existent built-in module node:node-fetch. Use global fetch (no import needed), node:test, and node:assert/strict.",
      ),
      true,
      bad.join("\n"),
    );
    const good = scaffoldManifestProblems(checkout, [
      {
        path: "tests/lookup.test.js",
        content:
          'const { test } = require("node:test");\nconst assert = require("node:assert/strict");\nconst fs = require("node:fs");\nconst fsp = require("node:fs/promises");\n',
      },
      { path: "server.js", content: 'const http = require("node:http");\n' },
    ]);
    assert.deepEqual(
      good.filter((problem) => problem.includes("non-existent built-in module")),
      [],
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("generateProduct removes a generated .js test when a repair writes the same test as .ts", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-234-stale-"));
  try {
    const result = await generateProduct({
      checkout,
      team: "team-a",
      title: "Add a lookup health service",
      provider: stubProvider((_message, call) => {
        if (call === 1) {
          return manifest(
            [
              { path: "package.json", content: packageJson() },
              { path: "server.js", content: server },
              { path: "tests/lookup.test.js", content: failingTest },
              { path: "Dockerfile", content: dockerfile },
            ],
            "Lookup service with a failing generated test.",
          );
        }
        return manifest(
          [{ path: "tests/lookup.test.ts", content: passingTest }],
          "Rewrite the lookup test as TypeScript.",
        );
      }),
    });
    assert.equal(result.ok, true, result.detail);
    assert.match(result.detail, /Attempt 1\/5 failed/);
    assert.match(result.detail, /Attempt 2\/5 succeeded/);
    assert.equal(existsSync(join(checkout, "tests/lookup.test.js")), false);
    assert.equal(existsSync(join(checkout, "tests/lookup.test.ts")), true);
    assert.equal(result.files.includes("tests/lookup.test.js"), false);
    assert.equal(existsSync(join(checkout, "server.js")), true);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("generateProduct keeps a pre-existing test file when a generated test shares its stem", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-234-existing-"));
  try {
    writeCheckoutFile(checkout, "tests/lookup.test.js", passingTest);
    const result = await generateProduct({
      checkout,
      team: "team-a",
      title: "Add a lookup health service",
      provider: stubProvider(() =>
        manifest(
          [
            { path: "package.json", content: packageJson() },
            { path: "server.js", content: server },
            { path: "tests/lookup.test.ts", content: passingTest },
            { path: "Dockerfile", content: dockerfile },
          ],
          "Lookup service with a TypeScript test.",
        ),
      ),
    });
    assert.equal(result.ok, true, result.detail);
    assert.equal(existsSync(join(checkout, "tests/lookup.test.js")), true);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("repairHints tell the Engineer to remove unused imports and variables reported by ESLint", () => {
  const output = `Failed to compile.

./app/lookup/page.tsx
3:10  Error: 'useEffect' is defined but never used.  @typescript-eslint/no-unused-vars
`;
  assert.equal(
    repairHints(output).includes("Hint: Remove every unused import and unused variable reported by ESLint."),
    true,
  );
  assert.equal(
    repairHints("'router' is defined but never used.").includes(
      "Hint: Remove every unused import and unused variable reported by ESLint.",
    ),
    true,
  );
  assert.deepEqual(repairHints("ordinary assertion failed"), []);
});

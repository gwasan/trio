import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import {
  capRepairExcerpt,
  capTestFailure,
  extractCompletedDelimitedFiles,
  generateProduct,
} from "../src/generate.ts";
import { draftEngineeringBrief } from "../src/planning.ts";
import { generatedTestProblems } from "../src/product-gate.ts";
import { formatRepoIndex, indexRepository } from "../src/repo-index.ts";
import "./fixture-browser-checkers.ts";

function put(root: string, relativePath: string, content: string): void {
  const path = join(root, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function delimited(summary: string, files: readonly { readonly path: string; readonly content: string }[]): string {
  return [
    `SUMMARY: ${summary}`,
    "TEST_COMMAND: npm test",
    "DOCKERFILE_PATH: Dockerfile",
    "",
    ...files.flatMap((file) => [`<<<FILE: ${file.path}>>>`, file.content.replace(/\n$/, ""), "<<<END_FILE>>>"]),
  ].join("\n");
}

function providerFromReplies(
  replies: readonly { readonly text: string; readonly stopReason?: string }[],
  seenPrompts: string[],
): ModelProvider {
  let index = 0;
  return {
    id: "bedrock",
    modelId: "stub-model",
    async complete(request) {
      seenPrompts.push(request.message);
      const reply = replies[Math.min(index, replies.length - 1)];
      index += 1;
      return reply?.text ?? "";
    },
    async completeDetailed(request) {
      seenPrompts.push(request.message);
      const reply = replies[Math.min(index, replies.length - 1)];
      index += 1;
      return {
        text: reply?.text ?? "",
        ...(reply?.stopReason === undefined ? {} : { stopReason: reply.stopReason }),
      };
    },
  };
}

test("issue 257: capTestFailure and capRepairExcerpt preserve middle TAP not ok and AssertionError amid verbose next build logs", () => {
  const buildNoise = Array.from(
    { length: 45 },
    (_, i) => `#    Generating static pages (${i}/45) ... Route /page-${i} 103 kB`,
  ).join("\n");
  const failingMiddle = [
    "# Subtest: home page renders hero",
    "not ok 2 - home page renders hero",
    "  ---",
    "  duration_ms: 812.4",
    "  failureType: 'testCodeFailure'",
    "  error: |-",
    "    AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:",
    "    + actual - expected",
    "    + 'Items'",
    "    - 'Check it is really them'",
    "  ...",
  ].join("\n");
  const passingTail = [
    buildNoise,
    "# Subtest: verify API and page",
    "ok 4 - verify API and page",
    "  ---",
    "  duration_ms: 32422.4",
    "  ...",
    "1..4",
    "# tests 4",
    "# pass 3",
    "# fail 1",
  ].join("\n");
  const hugeLog = `> test\n> node --test\n\nTAP version 13\n${buildNoise}\n${failingMiddle}\n${passingTail}`;

  const cappedTest = capTestFailure(hugeLog, 2500);
  assert.equal(cappedTest.length <= 2500, true);
  assert.match(cappedTest, /not ok 2 - home page renders hero/);
  assert.match(cappedTest, /AssertionError \[ERR_ASSERTION\]/);

  const cappedRepair = capRepairExcerpt(hugeLog, 1200);
  assert.equal(cappedRepair.length <= 1200, true);
  assert.match(cappedRepair, /not ok 2 - home page renders hero/);
  assert.match(cappedRepair, /AssertionError \[ERR_ASSERTION\]/);
});

test("issue 257: max_tokens with 3 completed files and 1 truncated block preserves the 3 files and requests only remaining files", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-issue-257-maxtokens-"));
  const prompts: string[] = [];
  try {
    put(
      checkout,
      "package.json",
      JSON.stringify({ name: "sample-app", version: "1.0.0", scripts: { test: "node --test", start: "node server.js" }, devDependencies: { "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" } }, null, 2),
    );
    put(checkout, "Dockerfile", "FROM node:22-alpine\nWORKDIR /app\nCOPY package.json .\nCOPY . .\nHEALTHCHECK CMD node -e 'process.exit(0)'\nUSER node\nCMD [\"node\", \"server.js\"]\n");

    const truncatedReply = [
      "SUMMARY: Ship modular app and tests.",
      "TEST_COMMAND: npm test",
      "DOCKERFILE_PATH: Dockerfile",
      "",
      "<<<FILE: lib/a.js>>>",
      "module.exports = { a: () => 'alpha' };",
      "<<<END_FILE>>>",
      "<<<FILE: lib/b.js>>>",
      "module.exports = { b: () => 'beta' };",
      "<<<END_FILE>>>",
      "<<<FILE: lib/c.js>>>",
      "module.exports = { c: () => 'gamma' };",
      "<<<END_FILE>>>",
      "<<<FILE: server.js>>>",
      "const http = require('node:http');",
      "const { a } = require('./lib/a');",
    ].join("\n");

    const extracted = extractCompletedDelimitedFiles(truncatedReply);
    assert.deepEqual(
      extracted.files.map((f) => f.path),
      ["lib/a.js", "lib/b.js", "lib/c.js"],
    );
    assert.equal(extracted.unclosedPath, "server.js");

    const completionReply = delimited("Complete server and test.", [
      {
        path: "server.js",
        content: [
          "const http = require('node:http');",
          "const { a } = require('./lib/a');",
          "const { b } = require('./lib/b');",
          "const { c } = require('./lib/c');",
          "const server = http.createServer((req, res) => {",
          "  if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ status: 'ok' })); return; }",
          "  res.writeHead(200, { 'content-type': 'text/html' });",
          "  res.end(`<!doctype html><html lang='en'><head><title>App</title><meta name='viewport' content='width=device-width, initial-scale=1'></head><body><main><h1>${a()}-${b()}-${c()}</h1></main></body></html>`);",
          "});",
          "if (require.main === module) server.listen(Number(process.env.PORT || 3000), '0.0.0.0');",
          "module.exports = { server };",
        ].join("\n"),
      },
      {
        path: "tests/app.test.js",
        content: [
          "const assert = require('node:assert/strict');",
          "const { test } = require('node:test');",
          "const { server } = require('../server.js');",
          "test('serves combined module output', async () => {",
          "  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));",
          "  try {",
          "    const { port } = server.address();",
          "    const res = await fetch(`http://127.0.0.1:${port}/`);",
          "    assert.equal(res.status, 200);",
          "    assert.match(await res.text(), /alpha-beta-gamma/);",
          "  } finally {",
          "    await new Promise((resolve) => server.close(resolve));",
          "  }",
          "});",
        ].join("\n"),
      },
    ]);

    const result = await generateProduct({
      checkout,
      team: "core",
      title: "Build modular HTTP service",
      provider: providerFromReplies(
        [
          { text: truncatedReply, stopReason: "max_tokens" },
          { text: completionReply, stopReason: "end_turn" },
        ],
        prompts,
      ),
    });

    assert.equal(result.ok, true, result.detail);
    assert.equal(prompts.length, 2);
    assert.match(prompts[1] ?? "", /Already-valid files preserved:.*lib\/a\.js.*lib\/b\.js.*lib\/c\.js/);
    assert.match(prompts[1] ?? "", /Complete server.js/);
    assert.match(prompts[1] ?? "", /Emit ONLY the files that need changes/);
    assert.equal(existsSync(join(checkout, "lib/a.js")), true);
    assert.equal(existsSync(join(checkout, "lib/b.js")), true);
    assert.equal(existsSync(join(checkout, "lib/c.js")), true);
    assert.equal(readFileSync(join(checkout, "lib/a.js"), "utf8").includes("alpha"), true);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("issue 257: incremental repair after 1-file failure preserves unchanged valid files on disk", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-issue-257-incremental-"));
  const prompts: string[] = [];
  try {
    put(
      checkout,
      "package.json",
      JSON.stringify({ name: "inc-app", version: "1.0.0", scripts: { test: "node --test", start: "node server.js" }, devDependencies: { "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" } }, null, 2),
    );
    put(checkout, "Dockerfile", "FROM node:22-alpine\nWORKDIR /app\nCOPY package.json .\nCOPY . .\nHEALTHCHECK CMD node -e 'process.exit(0)'\nUSER node\nCMD [\"node\", \"server.js\"]\n");

    const attempt1 = delimited("Initial service with a bug in greeting.", [
      {
        path: "lib/greet.js",
        content: "module.exports = { greet: () => 'wrong-value' };",
      },
      {
        path: "server.js",
        content: [
          "const http = require('node:http');",
          "const { greet } = require('./lib/greet');",
          "const server = http.createServer((req, res) => {",
          "  if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ status: 'ok' })); return; }",
          "  res.writeHead(200, { 'content-type': 'text/html' });",
          "  res.end(`<!doctype html><html lang='en'><head><title>App</title><meta name='viewport' content='width=device-width, initial-scale=1'></head><body><main><h1>${greet()}</h1></main></body></html>`);",
          "});",
          "if (require.main === module) server.listen(Number(process.env.PORT || 3000), '0.0.0.0');",
          "module.exports = { server };",
        ].join("\n"),
      },
      {
        path: "tests/app.test.js",
        content: [
          "const assert = require('node:assert/strict');",
          "const { test } = require('node:test');",
          "const { server } = require('../server.js');",
          "test('serves expected greeting', async () => {",
          "  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));",
          "  try {",
          "    const { port } = server.address();",
          "    const res = await fetch(`http://127.0.0.1:${port}/`);",
          "    assert.equal(res.status, 200);",
          "    assert.match(await res.text(), /expected-value/);",
          "  } finally {",
          "    await new Promise((resolve) => server.close(resolve));",
          "  }",
          "});",
        ].join("\n"),
      },
    ]);

    const attempt2OnlyFix = delimited("Fix greeting helper.", [
      {
        path: "lib/greet.js",
        content: "module.exports = { greet: () => 'expected-value' };",
      },
    ]);

    const result = await generateProduct({
      checkout,
      team: "core",
      title: "Build greeting HTTP service",
      provider: providerFromReplies(
        [
          { text: attempt1, stopReason: "end_turn" },
          { text: attempt2OnlyFix, stopReason: "end_turn" },
        ],
        prompts,
      ),
    });

    assert.equal(result.ok, true, result.detail);
    assert.equal(prompts.length, 2);
    assert.match(prompts[1] ?? "", /Already-valid files preserved:.*server\.js.*tests\/app\.test\.js/);
    assert.equal(readFileSync(join(checkout, "server.js"), "utf8").includes("greet()"), true);
    assert.equal(readFileSync(join(checkout, "lib/greet.js"), "utf8").includes("expected-value"), true);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("issue 257: workspace-wide nested-build and port 3002 guard flags pre-existing Next.js test files by name", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-issue-257-nested-build-"));
  try {
    put(
      checkout,
      "package.json",
      JSON.stringify(
        {
          name: "next-web",
          scripts: { build: "next build", start: "next start", test: "node --test" },
          dependencies: { next: "15.5.9", react: "19.2.3", "react-dom": "19.2.3" },
        },
        null,
        2,
      ),
    );
    put(checkout, "next.config.js", "module.exports = {};\n");
    put(
      checkout,
      "tests/verify.test.js",
      [
        "const test = require('node:test');",
        "const { execSync, spawn } = require('node:child_process');",
        "test('verify page', async () => {",
        "  execSync('npm run build', { stdio: 'inherit' });",
        "  const server = spawn('npx', ['next', 'start', '-p', '3002']);",
        "  server.kill();",
        "});",
      ].join("\n"),
    );

    const problems = generatedTestProblems(checkout);
    assert.equal(
      problems.some((p) => p.includes("tests/verify.test.js") && p.includes("runs a nested build")),
      true,
      problems.join("\n"),
    );
    assert.equal(
      problems.some((p) => p.includes("tests/verify.test.js") && p.includes("hardcodes port 3002")),
      true,
      problems.join("\n"),
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("issue 257: planner surfaces real package.json scripts.test and forbids Jest/RTL for node --test repos", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-issue-257-planner-"));
  try {
    put(
      checkout,
      "package.json",
      JSON.stringify(
        {
          name: "web-app",
          scripts: { build: "next build", test: "node --test" },
          dependencies: { next: "15.5.9" },
        },
        null,
        2,
      ),
    );
    put(checkout, "app/page.tsx", "export default function Page() { return <main>Home</main>; }\n");
    const index = indexRepository(checkout);
    assert.equal(index.testScript, "node --test");
    assert.match(formatRepoIndex(index), /Test script: node --test/);

    const brief = draftEngineeringBrief({
      request: "Update homepage layout and add tests",
      index,
    });
    assert.match(brief.briefText, /Test runner: node --test/);
    assert.match(brief.briefText, /do NOT propose Jest, Vitest, or React Testing Library/);
    assert.equal(
      brief.criteria.some((c) => c.includes("node --test") && c.includes("never Jest")),
      true,
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

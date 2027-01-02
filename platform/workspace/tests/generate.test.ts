import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { checkoutHasAutomatedTests, extractJsonObject, generateProduct, missingRequestedHexColours, normalizeDockerfileCopyLines, parseManifest, runTests, verifyGeneratedProduct } from "../src/generate.ts";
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

const trioVersion = (JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../../package.json"), "utf8")) as { version: string }).version;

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
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("lookup");
  }).listen(port, "0.0.0.0");
}
if (require.main === module) start();
module.exports = { start };
`;

const passingNodeTest = `const assert = require("node:assert/strict");
const { test } = require("node:test");
test("health payload is ok", () => {
  assert.equal(JSON.stringify({ status: "ok" }), '{"status":"ok"}');
});
`;

const rankedChat = {
  reply: "Lookup can search contacts three ways.",
  diagram: "```mermaid\nflowchart LR\nCustomer-->Lookup\n```",
  options: [
    { id: "approve-build", label: "Approve lookup search", detail: "Recommended. Build the search." },
    { id: "adjust-scope", label: "Narrow the search", detail: "Keep chatting to narrow the request." },
    { id: "hold", label: "Hold for now", detail: "Save the plan without starting work." },
  ],
};

test("extractJsonObject parses a json fence whose string value contains a nested mermaid fence", () => {
  const raw = `\`\`\`json\n${JSON.stringify(rankedChat, null, 2)}\n\`\`\``;
  const parsed = extractJsonObject(raw) as typeof rankedChat;
  assert.equal(parsed.reply, rankedChat.reply);
  assert.match(parsed.diagram, /```mermaid/);
  assert.equal(parsed.options.length, 3);
  assert.equal(parsed.options[0]?.id, "approve-build");
});

test("engineer prompt prefers Node built-ins and requires a customer-facing page for a web brief", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-generate-prompt-"));
  const prompts: string[] = [];
  try {
    writeFileSync(join(checkout, "README.md"), "shop\n");
    const result = await generateProduct({
      checkout,
      team: "team-a",
      title: "Build a mobile-first web app with colours #0b1f3f and #2bc4b8, typography, and a customer page",
      provider: stubProvider((message) => {
        prompts.push(message);
        return JSON.stringify({
          files: [
            {
              path: "package.json",
              content: `${JSON.stringify({ scripts: { test: "node --test tests/health.test.js", start: "node server.js" }, devDependencies: { "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" } }, null, 2)}\n`,
            },
            { path: "server.js", content: passingServer },
            { path: "tests/health.test.js", content: passingNodeTest },
            { path: "public/style.css", content: "body { color: #0b1f3f; background: #2bc4b8; }\n" },
            {
              path: "Dockerfile",
              content: "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nEXPOSE 3000\nUSER node\nHEALTHCHECK CMD true\nCMD [\"node\", \"server.js\"]\n",
            },
          ],
          summary: "Add a lookup health service with tests and a Dockerfile.",
          testCommand: "node --test tests/health.test.js",
          dockerfilePath: "Dockerfile",
        });
      }),
    });
    assert.equal(result.ok, true, result.detail);
    const prompt = prompts[0] ?? "";
    assert.match(prompt, /node:http/);
    assert.match(prompt, /node:test/);
    assert.match(prompt, /node:assert/);
    assert.match(prompt, /GET \//);
    assert.match(prompt, /HTML/i);
    assert.match(prompt, /CSS/i);
    assert.match(prompt, /GET \/health/);
    assert.match(prompt, /mobile-first/i);
    assert.match(prompt, /tests\/\*\.test\.js/);
    assert.match(prompt, /"node --test"/);
    assert.match(prompt, /Keep summary under 300 characters \(1-2 sentences\) and put all code inside files \(at least 1 file\)\./);
    assert.match(prompt, /scripts\.test/);
    assert.match(prompt, /process\.env\.PORT \|\| 3000/);
    assert.match(prompt, /require\.main === module/);
    assert.match(prompt, /CommonJS/);
    assert.match(prompt, /require\("node:test"\)/);
    assert.match(prompt, /Never use ESM import unless package.json explicitly sets "type": "module"/);
    assert.match(prompt, /"type": "module"/);
    assert.match(prompt, /Do not regenerate unchanged files like README\.md unless asked/);
    assert.match(prompt, /Always close every block with <<<END_FILE>>>/);
    assert.match(prompt, /Never mix require/);
    assert.match(prompt, /style\.css/);
    assert.match(prompt, /client\.js/);
    assert.match(prompt, /Content-Type/);
    assert.match(prompt, /COPY public \.\/public/);
    assert.match(prompt, /COPY public\.\/public/);
    assert.match(prompt, /<<<FILE: relative\/path>>>/);
    assert.match(prompt, /<<<END_FILE>>>/);
    assert.match(prompt, /SUMMARY:/);
    assert.match(prompt, /TEST_COMMAND:/);
    assert.match(prompt, /DOCKERFILE_PATH:/);
    assert.match(prompt, /<<<FILE: server\.js>>>/);
    assert.match(prompt, /server\.closeAllConnections\?\.\(\); server\.close\(\);/);
    assert.match(prompt, /Write ZERO code comments/);
    assert.match(prompt, /GET \/favicon\.ico/);
    assert.match(prompt, /<form>/);
    assert.match(prompt, /#rrggbb/);
    assert.equal(prompt.startsWith("SUMMARY: Ship a lookup HTTP service with tests."), true);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

function passingManifest(summary: string): string {
  return JSON.stringify({
    files: [
      {
        path: "package.json",
        content: `${JSON.stringify({ scripts: { test: "node --test tests/health.test.js", start: "node server.js" }, devDependencies: { "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" } }, null, 2)}\n`,
      },
      {
        path: "server.js",
        content: passingServer,
      },
      {
        path: "tests/health.test.js",
        content: passingNodeTest,
      },
      {
        path: "Dockerfile",
        content: "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nEXPOSE 3000\nUSER node\nHEALTHCHECK CMD true\nCMD [\"node\", \"server.js\"]\n",
      },
    ],
    summary,
    testCommand: "npm test",
    dockerfilePath: "Dockerfile",
  });
}

test("generateProduct repairs a manifest schema failure on attempt 2 and records both attempts", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-generate-schema-repair-"));
  const prompts: string[] = [];
  try {
    const result = await generateProduct({
      checkout,
      team: "team-a",
      title: "Add a lookup health service",
      provider: stubProvider((message) => {
        prompts.push(message);
        if (prompts.length === 1) {
          return JSON.stringify({
            files: [{ path: "README.md", content: "lookup\n" }],
            summary: "Incomplete lookup manifest.",
          });
        }
        return passingManifest("Add a lookup health service after repairing the manifest.");
      }),
    });
    assert.equal(result.ok, true, result.detail);
    assert.equal(prompts.length, 2);
    assert.match(prompts[1] ?? "", /manifest parsing or schema validation/i);
    assert.match(prompts[1] ?? "", /testCommand/i);
    assert.match(result.detail, /Attempt 1\/5 failed/);
    assert.match(result.detail, /Attempt 2\/5 succeeded/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("generateProduct repairs an npm test failure on attempt 2 with stderr and failing files", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-generate-test-repair-"));
  const prompts: string[] = [];
  try {
    const result = await generateProduct({
      checkout,
      team: "team-a",
      title: "Add a lookup health service",
      provider: stubProvider((message) => {
        prompts.push(message);
        if (prompts.length === 1) {
          return JSON.stringify({
            files: [
              {
                path: "package.json",
                content: `${JSON.stringify({ type: "module", scripts: { test: "node tests/health.test.js", start: "node server.js" }, devDependencies: { "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" } }, null, 2)}\n`,
              },
              {
                path: "server.js",
                content: "function start() {}\nif (require.main === module) start();\nmodule.exports = { start };\n",
              },
              {
                path: "tests/health.test.js",
                content: `import { test } from "node:test";
import "../server.js";
test("server module loads", () => {});
`,
              },
              {
                path: "Dockerfile",
                content: "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nEXPOSE 3000\nUSER node\nHEALTHCHECK CMD true\nCMD [\"node\", \"server.js\"]\n",
              },
            ],
            summary: "Broken lookup server with mixed modules.",
            testCommand: "npm test",
            dockerfilePath: "Dockerfile",
          });
        }
        return passingManifest("Add a lookup health service after repairing npm test.");
      }),
    });
    assert.equal(result.ok, true, result.detail);
    assert.equal(prompts.length, 2);
    assert.match(prompts[1] ?? "", /automated test command/i);
    assert.match(prompts[1] ?? "", /require is not defined/i);
    assert.match(prompts[1] ?? "", /server\.js/);
    assert.match(prompts[1] ?? "", /require\.main === module/);
    assert.match(result.detail, /Attempt 1\/5 failed/);
    assert.match(result.detail, /Attempt 2\/5 succeeded/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("generateProduct stops after 5 failed attempts", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-generate-retry-bound-"));
  let calls = 0;
  try {
    const result = await generateProduct({
      checkout,
      team: "team-a",
      title: "Add a lookup health service",
      provider: stubProvider(() => {
        calls += 1;
        return JSON.stringify({ summary: "still invalid" });
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(calls, 5);
    assert.match(result.detail, /Attempt 1\/5 failed/);
    assert.match(result.detail, /Attempt 2\/5 failed/);
    assert.match(result.detail, /Attempt 5\/5 failed/);
    assert.equal(result.detail.includes("Attempt 6/"), false);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("parseManifest accepts /Dockerfile and ./Dockerfile and defaults a blank path", () => {
  const files = [
    { path: "Dockerfile", content: "FROM node:22-alpine\n" },
    { path: "tests/health.test.js", content: "export {};\n" },
  ];
  const base = {
    files,
    summary: "Ship a lookup service.",
    testCommand: "node --test tests/health.test.js",
  };
  assert.equal(parseManifest(JSON.stringify({ ...base, dockerfilePath: "/Dockerfile" })).dockerfilePath, "Dockerfile");
  assert.equal(parseManifest(JSON.stringify({ ...base, dockerfilePath: "./Dockerfile" })).dockerfilePath, "Dockerfile");
  assert.equal(parseManifest(JSON.stringify({ ...base, dockerfilePath: "" })).dockerfilePath, "Dockerfile");
  assert.equal(parseManifest(JSON.stringify(base)).dockerfilePath, "Dockerfile");
  assert.throws(() => parseManifest(JSON.stringify({ ...base, dockerfilePath: "../Dockerfile" })), /relative path/);
});

test("generateProduct accepts a root test.js wired through package.json scripts.test", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-generate-testjs-"));
  try {
    const result = await generateProduct({
      checkout,
      team: "team-a",
      title: "Add a lookup health service",
      provider: stubProvider(() =>
        JSON.stringify({
          files: [
            {
              path: "package.json",
              content: `${JSON.stringify({ scripts: { test: "node --test test.js", start: "node server.js" }, devDependencies: { "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" } }, null, 2)}\n`,
            },
            { path: "server.js", content: passingServer },
            { path: "test.js", content: passingNodeTest },
            {
              path: "Dockerfile",
              content: "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nEXPOSE 3000\nUSER node\nHEALTHCHECK CMD true\nCMD [\"node\", \"server.js\"]\n",
            },
          ],
          summary: "Add a lookup service with a root test.js file.",
          testCommand: "node --test test.js",
          dockerfilePath: "/Dockerfile",
        }),
      ),
    });
    assert.equal(result.ok, true, result.detail);
    assert.equal(checkoutHasAutomatedTests(checkout), true);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("generateProduct installs declared dependencies before running tests and ignores node_modules", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-generate-install-"));
  try {
    mkdirSync(join(checkout, "vendor/tiny"), { recursive: true });
    writeFileSync(join(checkout, "vendor/tiny/package.json"), `${JSON.stringify({ name: "tiny", version: trioVersion, type: "module", main: "index.js" })}\n`);
    writeFileSync(join(checkout, "vendor/tiny/index.js"), "export const ready = true;\n");
    const result = await generateProduct({
      checkout,
      team: "team-a",
      title: "Add a lookup service that uses a local dependency",
      provider: stubProvider(() =>
        JSON.stringify({
          files: [
            {
              path: "package.json",
              content: `${JSON.stringify(
                {
                  type: "module",
                  dependencies: { tiny: "file:./vendor/tiny" },
                  scripts: { test: "node --test tests/dep.test.js", start: "node server.js" },
                  devDependencies: { "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" },
                },
                null,
                2,
              )}\n`,
            },
            {
              path: "server.js",
              content: `import { createServer } from "node:http";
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
  res.end("lookup");
}).listen(port, "0.0.0.0");
`,
            },
            {
              path: "tests/dep.test.js",
              content: `import assert from "node:assert/strict";
import { test } from "node:test";
import { ready } from "tiny";
test("installed dependency is importable", () => {
  assert.equal(ready, true);
});
`,
            },
            {
              path: "Dockerfile",
              content: "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nEXPOSE 3000\nUSER node\nHEALTHCHECK CMD true\nCMD [\"node\", \"src/server.js\"]\n",
            },
          ],
          summary: "Add a lookup service that imports an installed dependency.",
          testCommand: "node --test tests/dep.test.js",
          dockerfilePath: "Dockerfile",
        }),
      ),
    });
    assert.equal(result.ok, true, result.detail);
    assert.equal(readFileSync(join(checkout, ".gitignore"), "utf8").includes("node_modules"), true);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("runTests expands node tests/*.test.js against the checkout", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-generate-glob-"));
  try {
    mkdirSync(join(checkout, "tests"), { recursive: true });
    writeFileSync(
      join(checkout, "tests/health.test.js"),
      `const assert = require("node:assert/strict");
assert.equal(1 + 1, 2);
console.log("health glob ok");
`,
    );
    writeFileSync(
      join(checkout, "tests/ready.test.js"),
      `const assert = require("node:assert/strict");
assert.equal("lookup".includes("look"), true);
console.log("ready glob ok");
`,
    );
    const ran = runTests(checkout, "node tests/*.test.js");
    assert.equal(ran.ok, true, ran.out);
    assert.equal(ran.out.includes("MODULE_NOT_FOUND"), false);
    assert.equal(ran.out.includes("tests/*.test.js"), false);
    assert.match(ran.out, /health glob ok/);
    const discovered = runTests(checkout, "node --test tests/*.test.js");
    assert.equal(discovered.ok, true, discovered.out);
    const missing = runTests(checkout, "node test/*.test.js");
    assert.equal(missing.ok, false);
    assert.equal(missing.out, "Fix: no files matched test/*.test.js");
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("generateProduct runs node --check and repairs a JavaScript syntax error", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-generate-syntax-"));
  const prompts: string[] = [];
  try {
    const result = await generateProduct({
      checkout,
      team: "team-a",
      title: "Add a lookup health service",
      provider: stubProvider((message) => {
        prompts.push(message);
        if (prompts.length === 1) {
          return JSON.stringify({
            files: [
              {
                path: "package.json",
                content: `${JSON.stringify({ scripts: { test: "node --test", start: "node server.js" }, devDependencies: { "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" } }, null, 2)}\n`,
              },
              {
                path: "server.js",
                content: 'const status = "unclosed;\nmodule.exports = { status };\n',
              },
              {
                path: "tests/health.test.js",
                content: passingNodeTest,
              },
              {
                path: "Dockerfile",
                content: "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nEXPOSE 3000\nUSER node\nHEALTHCHECK CMD true\nCMD [\"node\", \"server.js\"]\n",
              },
            ],
            summary: "Broken lookup server with an unclosed string.",
            testCommand: "node --test",
            dockerfilePath: "Dockerfile",
          });
        }
        return passingManifest("Add a lookup health service after repairing syntax.");
      }),
    });
    assert.equal(result.ok, true, result.detail);
    assert.equal(prompts.length, 2);
    assert.match(prompts[1] ?? "", /SyntaxError|Invalid or unexpected token|unclosed/i);
    assert.match(prompts[1] ?? "", /server\.js/);
    assert.match(prompts[1] ?? "", /Previously written files remain on disk/);
    assert.match(prompts[1] ?? "", /ONLY the files that need changes/);
    assert.match(result.detail, /Attempt 1\/5 failed/);
    assert.match(result.detail, /Attempt 2\/5 succeeded/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("generateProduct keeps previously written files when a repair returns only changed files", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-generate-partial-repair-"));
  const prompts: string[] = [];
  try {
    const result = await generateProduct({
      checkout,
      team: "team-a",
      title: "Add a lookup health service",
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
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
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
test("failing assertion", () => {
  assert.equal(1, 2);
});
`,
              },
              {
                path: "Dockerfile",
                content: "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nEXPOSE 3000\nUSER node\nHEALTHCHECK CMD true\nCMD [\"node\", \"server.js\"]\n",
              },
            ],
            summary: "Lookup health service with a failing assertion.",
            testCommand: "node --test tests/health.test.js",
            dockerfilePath: "Dockerfile",
          });
        }
        return JSON.stringify({
          files: [
            {
              path: "tests/health.test.js",
              content: passingNodeTest,
            },
          ],
          summary: "Repair the failing lookup health test.",
          testCommand: "node --test tests/health.test.js",
          dockerfilePath: "Dockerfile",
        });
      }),
    });
    assert.equal(result.ok, true, result.detail);
    assert.equal(prompts.length, 2);
    assert.match(prompts[1] ?? "", /Previously written files remain on disk/);
    assert.equal(existsSync(join(checkout, "server.js")), true);
    assert.equal(existsSync(join(checkout, "package.json")), true);
    assert.equal(existsSync(join(checkout, "Dockerfile")), true);
    assert.equal(existsSync(join(checkout, "tests/health.test.js")), true);
    assert.equal(result.files.includes("Dockerfile"), true);
    assert.equal(result.files.includes("package.json"), true);
    assert.equal(result.files.includes("server.js"), true);
    assert.equal(result.files.includes("tests/health.test.js"), true);
    assert.equal(result.files.includes(".github/workflows/trio-product-gate.yml"), true);
    assert.equal(checkoutHasAutomatedTests(checkout, result.files), true);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

function delimitedManifest(
  files: readonly { readonly path: string; readonly content: string }[],
  summary: string,
  testCommand = "npm test",
  dockerfilePath = "Dockerfile",
): string {
  const blocks = files.map((file) => `<<<FILE: ${file.path}>>>\n${file.content.replace(/\n$/, "")}\n<<<END_FILE>>>`);
  return [`SUMMARY: ${summary}`, `TEST_COMMAND: ${testCommand}`, `DOCKERFILE_PATH: ${dockerfilePath}`, "", ...blocks].join("\n");
}

test("normalizeDockerfileCopyLines repairs merged COPY destinations and leaves valid lines unchanged", () => {
  assert.equal(normalizeDockerfileCopyLines("COPY ..\n"), "COPY . .\n");
  assert.equal(normalizeDockerfileCopyLines("COPY..\n"), "COPY . .\n");
  assert.equal(normalizeDockerfileCopyLines("COPY package.json./\n"), "COPY package.json ./\n");
  assert.equal(normalizeDockerfileCopyLines("COPY package.json.\n"), "COPY package.json .\n");
  assert.equal(normalizeDockerfileCopyLines("COPY public./public\n"), "COPY public ./public\n");
  assert.equal(normalizeDockerfileCopyLines("COPY package.json ./\n"), "COPY package.json ./\n");
  assert.equal(normalizeDockerfileCopyLines("COPY . .\n"), "COPY . .\n");
  const dockerfile = "FROM node:22-alpine\nCOPY package.json./\nCOPY..\nCMD [\"node\", \"server.js\"]\n";
  const parsed = parseManifest(
    ["SUMMARY: Repair merged COPY lines.", "TEST_COMMAND: npm test", "DOCKERFILE_PATH: Dockerfile", "<<<FILE: Dockerfile>>>", dockerfile.replace(/\n$/, ""), "<<<END_FILE>>>"].join(
      "\n",
    ),
  );
  assert.equal(parsed.files[0]?.content.includes("COPY package.json ./"), true);
  assert.equal(parsed.files[0]?.content.includes("COPY . ."), true);
});

test("parseManifest reads a delimited manifest with raw HTML, CSS, JS, and a Dockerfile", () => {
  const html = `<div class="badge">Lookup</div>\n`;
  const css = `.badge { color: "#0b1f3f"; content: "it's ready"; }\n`;
  const js = "const label = \"badge\";\nconst note = `line 1\nline 2`;\nmodule.exports = { label, note };\n";
  const dockerfile = "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nCMD [\"node\", \"server.js\"]\n";
  const raw = [
    "```",
    "summary: Ship a lookup page with raw HTML attributes.",
    "test_command: npm test",
    "dockerfile_path: Dockerfile",
    "",
    "<<<FILE: public/index.html>>>",
    html.replace(/\n$/, ""),
    "<<<END_FILE>>>",
    "<<<FILE: public/style.css>>>",
    css.replace(/\n$/, ""),
    "<<<END_FILE>>>",
    "<<<FILE: public/client.js>>>",
    js.replace(/\n$/, ""),
    "<<<END_FILE>>>",
    "<<<FILE: Dockerfile>>>",
    dockerfile.replace(/\n$/, ""),
    "<<<END_FILE>>>",
    "```",
  ].join("\r\n");
  const parsed = parseManifest(raw);
  assert.equal(parsed.summary, "Ship a lookup page with raw HTML attributes.");
  assert.equal(parsed.testCommand, "npm test");
  assert.equal(parsed.dockerfilePath, "Dockerfile");
  assert.equal(parsed.files.find((file) => file.path === "public/index.html")?.content.includes(`<div class="badge">Lookup</div>`), true);
  assert.equal(parsed.files.find((file) => file.path === "public/style.css")?.content.includes(`content: "it's ready"`), true);
  assert.equal(parsed.files.find((file) => file.path === "public/client.js")?.content.includes("const label = \"badge\";"), true);
  assert.equal(parsed.files.find((file) => file.path === "public/client.js")?.content.includes("`line 1\nline 2`"), true);
  assert.equal(parsed.files.find((file) => file.path === "Dockerfile")?.content.includes("CMD [\"node\", \"server.js\"]"), true);
});

test("parseManifest rejects an unclosed delimited FILE block", () => {
  assert.throws(
    () =>
      parseManifest(
        ["SUMMARY: Truncated lookup page.", "TEST_COMMAND: npm test", "DOCKERFILE_PATH: Dockerfile", "<<<FILE: public/index.html>>>", `<div class="badge">Lookup</div>`].join(
          "\n",
        ),
      ),
    /unclosed <<<FILE: public\/index.html>>> block in delimited manifest/,
  );
});

test("parseManifest rejects path traversal and hardcoded secrets in a delimited manifest", () => {
  assert.throws(
    () =>
      parseManifest(
        delimitedManifest(
          [
            { path: "../escape.js", content: "module.exports = {};\n" },
            { path: "Dockerfile", content: "FROM node:22-alpine\n" },
          ],
          "Refuse a traversal write.",
        ),
      ),
    /refused to write \.\.\/escape\.js/,
  );
  assert.throws(
    () =>
      parseManifest(
        delimitedManifest(
          [
            { path: "secret.js", content: "module.exports = { key: \"AKIAIOSFODNN7EXAMPLE\" };\n" },
            { path: "Dockerfile", content: "FROM node:22-alpine\n" },
          ],
          "Refuse a hardcoded secret.",
        ),
      ),
    /secret\.js contains a hardcoded secret/,
  );
});

test("parseManifest still accepts a JSON file manifest", () => {
  const parsed = parseManifest(
    JSON.stringify({
      files: [
        { path: "Dockerfile", content: "FROM node:22-alpine\n" },
        { path: "tests/health.test.js", content: "export {};\n" },
      ],
      summary: "Ship a lookup service from JSON.",
      testCommand: "node --test tests/health.test.js",
      dockerfilePath: "Dockerfile",
    }),
  );
  assert.equal(parsed.summary, "Ship a lookup service from JSON.");
  assert.equal(parsed.files.length, 2);
  assert.equal(parsed.dockerfilePath, "Dockerfile");
});

test("generateProduct succeeds when the model returns a delimited manifest", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-generate-delimited-"));
  try {
    const result = await generateProduct({
      checkout,
      team: "team-a",
      title: "Add a lookup health service",
      provider: stubProvider(() =>
        delimitedManifest(
          [
            {
              path: "package.json",
              content: `${JSON.stringify({ scripts: { test: "node --test tests/health.test.js", start: "node server.js" }, devDependencies: { "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" } }, null, 2)}\n`,
            },
            { path: "server.js", content: passingServer },
            { path: "tests/health.test.js", content: passingNodeTest },
            {
              path: "Dockerfile",
              content: "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nEXPOSE 3000\nUSER node\nHEALTHCHECK CMD true\nCMD [\"node\", \"server.js\"]\n",
            },
          ],
          "Add a lookup health service from a delimited manifest.",
        ),
      ),
    });
    assert.equal(result.ok, true, result.detail);
    assert.equal(existsSync(join(checkout, "server.js")), true);
    assert.equal(existsSync(join(checkout, "Dockerfile")), true);
    assert.equal(readFileSync(join(checkout, "server.js"), "utf8").includes("require.main === module"), true);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("parseManifest trims a summary longer than 2000 characters when the rest is valid", () => {
  const files = [
    { path: "Dockerfile", content: "FROM node:22-alpine\n" },
    { path: "tests/health.test.js", content: "export {};\n" },
  ];
  const summary = `Ship a lookup service. ${"x".repeat(2100)}`;
  const parsed = parseManifest(
    JSON.stringify({
      files,
      summary,
      testCommand: "node --test tests/health.test.js",
      dockerfilePath: "Dockerfile",
    }),
  );
  assert.equal(parsed.summary.length, 2000);
  assert.equal(parsed.summary, summary.slice(0, 2000));
  assert.throws(
    () =>
      parseManifest(
        JSON.stringify({
          files: [],
          summary,
          testCommand: "node --test tests/health.test.js",
          dockerfilePath: "Dockerfile",
        }),
      ),
    /file manifest schema/,
  );
});

const htmlServer = (faviconStatus: number) => `const { createServer } = require("node:http");
function start() {
  const port = Number(process.env.PORT || 3000);
  createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (req.url === "/favicon.ico") {
      res.writeHead(${faviconStatus});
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

test("verifyGeneratedProduct fails when GET / is HTML and /favicon.ico is 404", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-verify-favicon-"));
  try {
    writeFileSync(join(checkout, "package.json"), `${JSON.stringify({ scripts: { start: "node server.js", test: "node --test" } })}\n`);
    writeFileSync(join(checkout, "server.js"), htmlServer(404));
    const verified = await verifyGeneratedProduct({ root: checkout, title: "Add a lookup page" });
    assert.equal(verified.ok, false);
    assert.match(verified.out, /Serve HTTP 204 for GET \/favicon\.ico/);
    writeFileSync(join(checkout, "server.js"), htmlServer(204));
    const passed = await verifyGeneratedProduct({ root: checkout, title: "Add a lookup page" });
    assert.equal(passed.ok, true, passed.out);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("verifyGeneratedProduct fails when requested hex colours are missing from HTML and CSS", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-verify-hex-"));
  try {
    writeFileSync(join(checkout, "package.json"), `${JSON.stringify({ scripts: { start: "node server.js", test: "node --test" } })}\n`);
    writeFileSync(join(checkout, "server.js"), htmlServer(204));
    writeFileSync(join(checkout, "public.css"), "body { color: #0b1f3f; }\n");
    mkdirSync(join(checkout, "public"), { recursive: true });
    writeFileSync(join(checkout, "public/style.css"), "body { color: #0b1f3f; }\n");
    assert.deepEqual(missingRequestedHexColours(checkout, "Use #0b1f3f and #2bc4b8"), ["#2bc4b8"]);
    const verified = await verifyGeneratedProduct({
      root: checkout,
      title: "Build a page with #0b1f3f and #2bc4b8",
    });
    assert.equal(verified.ok, false);
    assert.match(verified.out, /#2bc4b8/);
    writeFileSync(join(checkout, "public/style.css"), "body { color: #0B1F3F; background: #2bc4b8; }\n");
    const passed = await verifyGeneratedProduct({
      root: checkout,
      title: "Build a page with #0b1f3f and #2bc4b8",
    });
    assert.equal(passed.ok, true, passed.out);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("generateProduct fails npm run gate when generated server.js contains a comment", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-generate-gate-comment-"));
  try {
    const result = await generateProduct({
      checkout,
      team: "team-a",
      title: "Add a lookup health service",
      provider: stubProvider(() =>
        JSON.stringify({
          files: [
            {
              path: "package.json",
              content: `${JSON.stringify({ scripts: { test: "node --test tests/health.test.js", start: "node server.js" }, devDependencies: { "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" } }, null, 2)}\n`,
            },
            {
              path: "server.js",
              content: `${passingServer.replace("if (req.url === \"/health\") {", "if (req.url === \"/health\") {\n      // 404 for unknown routes")}`,
            },
            { path: "tests/health.test.js", content: passingNodeTest },
            {
              path: "Dockerfile",
              content: "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nEXPOSE 3000\nUSER node\nHEALTHCHECK CMD true\nCMD [\"node\", \"server.js\"]\n",
            },
          ],
          summary: "Add a lookup health service with a comment in server.js.",
          testCommand: "node --test tests/health.test.js",
          dockerfilePath: "Dockerfile",
        }),
      ),
    });
    assert.equal(result.ok, false);
    assert.match(result.detail, /comment/i);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

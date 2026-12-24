import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { checkoutHasAutomatedTests, extractJsonObject, generateProduct, parseManifest } from "../src/generate.ts";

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
      team: "lookup",
      title: "Build a mobile-first web app with colours #0b1f3f and #2bc4b8, typography, and a customer page",
      provider: stubProvider((message) => {
        prompts.push(message);
        return JSON.stringify({
          files: [
            {
              path: "package.json",
              content: `${JSON.stringify({ type: "module", scripts: { test: "node --test tests/health.test.js" } }, null, 2)}\n`,
            },
            {
              path: "tests/health.test.js",
              content: `import assert from "node:assert/strict";
import { test } from "node:test";
test("health payload is ok", () => {
  assert.equal(JSON.stringify({ status: "ok" }), '{"status":"ok"}');
});
`,
            },
            {
              path: "Dockerfile",
              content: "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nEXPOSE 3000\nCMD [\"node\", \"src/server.js\"]\n",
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
    assert.match(prompt, /scripts\.test/);
    assert.match(prompt, /process\.env\.PORT \|\| 3000/);
    assert.match(prompt, /require\.main === module/);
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
      team: "lookup",
      title: "Add a lookup health service",
      provider: stubProvider(() =>
        JSON.stringify({
          files: [
            {
              path: "package.json",
              content: `${JSON.stringify({ type: "module", scripts: { test: "node test.js" } }, null, 2)}\n`,
            },
            {
              path: "test.js",
              content: `import assert from "node:assert/strict";
assert.equal(1 + 1, 2);
console.log("ok");
`,
            },
            {
              path: "Dockerfile",
              content: "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nEXPOSE 3000\nCMD [\"node\", \"server.js\"]\n",
            },
          ],
          summary: "Add a lookup service with a root test.js file.",
          testCommand: "node test.js",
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
      team: "lookup",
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
                  scripts: { test: "node --test tests/dep.test.js" },
                },
                null,
                2,
              )}\n`,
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
              content: "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nEXPOSE 3000\nCMD [\"node\", \"src/server.js\"]\n",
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

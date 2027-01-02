import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { ModelProvider, ToolConversationRequest } from "../../model-provider/src/index.ts";
import { generateProduct } from "../src/generate.ts";
import { readGateStamp, worktreeTreeHash, writeGateStamp } from "../src/gate-stamp.ts";
import "./fixture-browser-checkers.ts";

const server = `const { createServer } = require("node:http");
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

const nodeTest = `const assert = require("node:assert/strict");
const { test } = require("node:test");
test("health payload is ok", () => {
  assert.equal(JSON.stringify({ status: "ok" }), '{"status":"ok"}');
});
`;

const dockerfile = "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nEXPOSE 3000\nUSER node\nHEALTHCHECK CMD true\nCMD [\"node\", \"server.js\"]\n";

test("generateProduct uses the tool loop when the provider supports native tool calling", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-tool-generate-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: checkout });
  try {
    let turns = 0;
    const seen: ToolConversationRequest[] = [];
    const provider: ModelProvider = {
      id: "bedrock",
      modelId: "stub-tools",
      complete: async () => {
        throw new Error("single-turn path should not run");
      },
      converseTools: async (request) => {
        seen.push(request);
        turns += 1;
        if (turns === 1) {
          return {
            text: "",
            stopReason: "tool_use",
            toolCalls: [
              {
                id: "p",
                name: "write_file",
                input: {
                  path: "package.json",
                  content: `${JSON.stringify({ name: "lookup", scripts: { test: "node --test tests/health.test.js", start: "node server.js" }, devDependencies: { "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" } }, null, 2)}\n`,
                },
              },
              { id: "s", name: "write_file", input: { path: "server.js", content: server } },
              { id: "t", name: "write_file", input: { path: "tests/health.test.js", content: nodeTest } },
              { id: "d", name: "write_file", input: { path: "Dockerfile", content: dockerfile } },
            ],
          };
        }
        const tree = worktreeTreeHash(checkout);
        writeGateStamp(checkout, tree);
        assert.notEqual(tree, "");
        assert.equal(readGateStamp(checkout), tree);
        return { text: "Implemented the lookup service.", toolCalls: [], stopReason: "end_turn" };
      },
    };
    const result = await generateProduct({
      checkout,
      team: "team-a",
      title: "Add a lookup health service",
      provider,
    });
    assert.equal(result.ok, true, result.detail);
    assert.equal(readFileSync(join(checkout, "server.js"), "utf8").includes("createServer"), true);
    assert.equal(seen.length >= 2, true);
    assert.equal(seen[0]?.tools?.length, 6);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

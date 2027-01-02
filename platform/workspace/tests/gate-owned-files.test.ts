import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { ModelProvider } from "../../model-provider/src/index.ts";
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
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("lookup");
  }).listen(port, "0.0.0.0");
}
if (require.main === module) start();
module.exports = { start };
`;
const dockerfile = "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nEXPOSE 3000\nUSER node\nHEALTHCHECK CMD true\nCMD [\"node\", \"server.js\"]\n";

test("a gate file attached by Trio on a failed attempt does not block the next driver attempt", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-gate-owned-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: checkout });
  try {
    let turns = 0;
    const provider: ModelProvider = {
      id: "bedrock",
      modelId: "stub-tools",
      complete: async () => "",
      converseTools: async () => {
        turns += 1;
        if (turns === 1) {
          return {
            text: "",
            stopReason: "tool_use",
            toolCalls: [
              { id: "p", name: "write_file", input: { path: "package.json", content: `${JSON.stringify({ name: "lookup", scripts: { test: "node --test tests/health.test.js", start: "node server.js" }, devDependencies: { "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" } }, null, 2)}\n` } },
              { id: "s", name: "write_file", input: { path: "server.js", content: server } },
              { id: "d", name: "write_file", input: { path: "Dockerfile", content: dockerfile } },
              {
                id: "t",
                name: "write_file",
                input: {
                  path: "tests/health.test.js",
                  content: 'const assert = require("node:assert/strict");\nconst { test } = require("node:test");\ntest("fails first", () => {\n  assert.equal(1, 2);\n});\n',
                },
              },
            ],
          };
        }
        if (turns === 2) {
          const tree = worktreeTreeHash(checkout);
          writeGateStamp(checkout, tree);
          assert.notEqual(tree, "");
          assert.equal(readGateStamp(checkout), tree);
          return { text: "done", toolCalls: [], stopReason: "end_turn" };
        }
        if (turns === 3) {
          return {
            text: "",
            stopReason: "tool_use",
            toolCalls: [
              {
                id: "t2",
                name: "write_file",
                input: {
                  path: "tests/health.test.js",
                  content: 'const assert = require("node:assert/strict");\nconst { test } = require("node:test");\ntest("health payload is ok", () => {\n  assert.equal(JSON.stringify({ status: "ok" }), \'{"status":"ok"}\');\n});\n',
                },
              },
            ],
          };
        }
        const tree = worktreeTreeHash(checkout);
        writeGateStamp(checkout, tree);
        assert.notEqual(tree, "");
        assert.equal(readGateStamp(checkout), tree);
        return { text: "fixed", toolCalls: [], stopReason: "end_turn" };
      },
    };
    const result = await generateProduct({ checkout, team: "team-a", title: "Add a lookup health service", provider });
    assert.equal(result.detail.includes("refused to write scripts/trio-product-gate.mjs"), false, result.detail);
    assert.equal(result.ok, true, result.detail);
    assert.equal(readFileSync(join(checkout, "tests/health.test.js"), "utf8").includes("health payload is ok"), true);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

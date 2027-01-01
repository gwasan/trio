import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { DELIVERY_STAMP_REFUSAL, readGateStamp } from "../src/gate-stamp.ts";
import { generateProduct } from "../src/generate.ts";
import { attachProductGate } from "../src/product-gate.ts";
import { linkBrowserCheckers } from "./fixture-browser-checkers.ts";

function write(root: string, name: string, text: string): void {
  mkdirSync(dirname(join(root, name)), { recursive: true });
  writeFileSync(join(root, name), text);
}

test("a hand-in from a builder session that never ran the gate is refused and the refusal returns to that session", { timeout: 300_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "trio-no-hook-"));
  const saved = { ...process.env };
  try {
    const checkout = join(root, "team", "checkout", "shop");
    write(checkout, "package.json", JSON.stringify({ name: "shop", scripts: { test: "node --test tests/health.test.js", start: "node server.js" } }) + "\n");
    write(checkout, ".gitignore", "node_modules/\n");
    write(checkout, "server.js", "const { createServer } = require(\"node:http\");\ncreateServer((req, res) => {\n  res.writeHead(200, { \"content-type\": \"application/json\" });\n  res.end(JSON.stringify({ status: \"ok\" }));\n}).listen(Number(process.env.PORT || 3000), \"0.0.0.0\");\n");
    write(checkout, "tests/health.test.js", "const { test } = require(\"node:test\");\ntest(\"health\", () => {});\n");
    write(checkout, "Dockerfile", "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nUSER node\nHEALTHCHECK CMD true\nCMD [\"node\", \"server.js\"]\n");
    attachProductGate(checkout, "node");
    linkBrowserCheckers(checkout);
    for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "seed"]]) {
      execFileSync("git", ["-c", "user.name=seed", "-c", "user.email=seed@localhost", ...args], { cwd: checkout });
    }
    const turns = join(root, "turns.jsonl");
    const builder = join(root, "opencode");
    writeFileSync(builder, [
      "#!" + process.execPath,
      "const fs = require('node:fs');",
      "const args = process.argv.slice(2);",
      "fs.appendFileSync(" + JSON.stringify(turns) + ", JSON.stringify({ prompt: args.at(-1), continued: args.includes('--continue') }) + '\\n');",
      "fs.writeFileSync('tests/orders.test.js', \"const { test } = require('node:test');\\ntest('orders', () => {});\\n\");",
      "",
    ].join("\n"));
    chmodSync(builder, 0o755);
    Object.assign(process.env, { TRIO_BUILDER_DRIVER: "opencode", TRIO_OPENCODE_BIN: builder, TRIO_PROVIDER: "openai-compatible", TRIO_BASE_URL: "http://127.0.0.1:9", TRIO_API_KEY: "stand-in", TRIO_MODEL: "scripted" });
    delete process.env.TRIO_COST_CONTROL_DIR;
    const provider = { id: "openai-compatible" as const, modelId: "scripted", complete: async () => { throw new Error("Model calls are forbidden in this test."); } };
    const result = await generateProduct({ checkout, team: "team-a", teamDir: join(root, "team"), title: "Add an orders test", provider });
    assert.equal(existsSync(turns), true, result.detail);
    const seen = readFileSync(turns, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { prompt: string; continued: boolean });
    assert.equal(result.ok, false, result.detail);
    assert.equal(seen.length > 1, true, result.detail);
    assert.deepEqual(seen.slice(1).map((turn) => [turn.prompt, turn.continued]), seen.slice(1).map(() => [DELIVERY_STAMP_REFUSAL, true]));
    assert.equal(readGateStamp(checkout), "");
    assert.match(result.detail, /Delivery refused/);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { runEngineer } from "../src/delivery.ts";
import { attachProductGate } from "../src/product-gate.ts";
import { DELIVERY_STAMP_REFUSAL, readGateStamp, worktreeTreeHash, writeGateStamp } from "../src/gate-stamp.ts";
import { checkoutPath } from "../src/config.ts";
import { readFileSync } from "node:fs";
import { linkBrowserCheckers } from "./fixture-browser-checkers.ts";

process.env.TRIO_BUILDER_DRIVER = "tool-loop";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=seed", "-c", "user.email=seed@localhost", ...args], { cwd, encoding: "utf8" }).trim();
}

function write(dir: string, name: string, text: string): void {
  mkdirSync(join(dir, name, ".."), { recursive: true });
  writeFileSync(join(dir, name), text);
}

test("a valid builder stamp does not allow delivery when Trio product checks fail", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "trio-stamp-order-"));
  const saved = { ...process.env };
  try {
    const seed = join(scratch, "seed");
    mkdirSync(seed, { recursive: true });
    write(seed, "package.json", JSON.stringify({ name: "northwind-orders", scripts: { test: "node --test tests/health.test.js", start: "node server.js" } }) + "\n");
    write(seed, "server.js", "const { createServer } = require(\"node:http\");\ncreateServer((req, res) => {\n  if (req.url === \"/health\") { res.writeHead(200, { \"content-type\": \"application/json\" }); res.end(JSON.stringify({ status: \"ok\" })); return; }\n  res.writeHead(200, { \"content-type\": \"text/plain\" }); res.end(\"orders\");\n}).listen(Number(process.env.PORT || 3000), \"0.0.0.0\");\n");
    write(seed, "tests/health.test.js", "const { test } = require(\"node:test\");\ntest(\"health\", () => {});\n");
    write(seed, "Dockerfile", "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nUSER node\nHEALTHCHECK CMD true\nCMD [\"node\", \"server.js\"]\n");
    attachProductGate(seed);
    linkBrowserCheckers(seed);
    git(seed, "init", "-b", "main");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "seed");
    const remotes = join(scratch, "remotes");
    const remote = join(remotes, "example/northwind-api.git");
    mkdirSync(remotes, { recursive: true });
    git(scratch, "clone", "-q", "--bare", seed, remote);
    const bin = join(scratch, "bin");
    mkdirSync(bin, { recursive: true });
    const calls=join(scratch,"gh-calls");
    writeFileSync(calls,"");
    writeFileSync(join(bin,"gh"), [
      "#!/bin/sh",
      'echo "$*" >> "'+calls+'"',
      'if [ "$1 $2" = "issue list" ]; then echo "[]"; exit 0; fi',
      'if [ "$1 $2" = "issue create" ]; then echo https://github.com/example/northwind-api/issues/1; exit 0; fi',
      'if [ "$1 $2" = "pr list" ]; then echo "[]"; exit 0; fi',
      "echo https://github.com/example/northwind-api/pull/2",
      "",
    ].join(String.fromCharCode(10)));
    chmodSync(join(bin, "gh"), 0o755);
    Object.assign(process.env, {
      PATH: bin + delimiter + (process.env.PATH ?? ""),
      GITHUB_TOKEN: "stand-in",
      TRIO_DELIVERY_MODE: "github",
      TRIO_BUILDER_DRIVER: "tool-loop",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "url.file://" + remotes + "/.insteadOf",
      GIT_CONFIG_VALUE_0: "https://github.com/",
    });
    const checkout = checkoutPath(join(scratch, "data/teams/operations"), { name: "northwind-api", repo: "example/northwind-api", defaultBranch: "main" });
    const stamps: { tree: string; recorded: string }[] = [];
    let turn = 0;
    const provider: ModelProvider = {
      id: "bedrock" as const,
      modelId: "stub-tools",
      complete: async () => "",
      converseTools: async () => {
        turn += 1;
        if (turn % 2 === 1) {
          return {
            text: "",
            stopReason: "tool_use",
            toolCalls: [
              { id: "w0", name: "write_file", input: { path: "alerts.js", content: "module.exports = { alerts: true };\n" } },
            ],
          };
        }
        const tree = worktreeTreeHash(checkout);
        writeGateStamp(checkout, tree);
        stamps.push({ tree, recorded: readGateStamp(checkout) });
        return { text: "done", toolCalls: [], stopReason: "end_turn" };
      },
    };
    const result = await runEngineer({
      team: "operations",
      title: "Add order alerts to the orders service",
      repos: [{ name: "northwind-api", repo: "example/northwind-api", defaultBranch: "main" }],
      teamDir: join(scratch, "data/teams/operations"),
      provider,
    });
    const detail = result.checks.map((check) => check.detail).join("\n");
    assert.ok(stamps.length > 0, detail);
    for (const stamp of stamps) {
      assert.match(stamp.recorded, /^[0-9a-f]{40,64}$/);
      assert.equal(stamp.recorded, stamp.tree);
    }
    const expected = "Fix: product source changed without adding or updating an automated test under tests/. Add or update a runtime automated test that covers the changed behaviour.";
    assert.ok(detail.includes(expected), detail);
    assert.equal(detail.includes(DELIVERY_STAMP_REFUSAL), false, detail);
    assert.equal(result.pullUrl, "");
    const ghCalls = readFileSync(calls, "utf8").trim().split(String.fromCharCode(10));
    assert.deepEqual(ghCalls.filter((call) => call.startsWith("pr create")), []);
  } finally {
    process.env = saved;
    rmSync(scratch, { recursive: true, force: true });
  }
});


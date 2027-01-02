import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { attachProductGate } from "../src/product-gate.ts";

function write(root: string, rel: string, text: string): void {
  const path = join(root, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

test("a baseline commit that matches the base branch is not judged against its parent", () => {
  const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "trio-baseline-"));
  try {
    write(root, "package.json", JSON.stringify({ name: "baseline", private: true, type: "module", scripts: { start: "node server.mjs", test: "node --test" } }) + "\n");
    write(root, "server.mjs", "import http from 'node:http';\nhttp.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ status: 'ok' })); }).listen(Number(process.env.PORT || 3000));\n");
    write(root, "tests/health.test.mjs", "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(1, 1));\n");
    write(root, "Dockerfile", "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nUSER node\nHEALTHCHECK CMD node -e \"process.exit(0)\"\nCMD [\"node\", \"server.mjs\"]\n");
    const git = (args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
    git(["init", "-b", "main"]);
    git(["config", "user.name", "Gaurav Wasan"]);
    git(["config", "user.email", "gaurav.wasan@gmail.com"]);
    git(["add", "."]);
    git(["commit", "-m", "initial"]);
    write(root, "server.mjs", "import http from 'node:http';\nhttp.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ status: 'ok', baseline: true })); }).listen(Number(process.env.PORT || 3000));\n");
    attachProductGate(root, "node");
    git(["add", "."]);
    git(["commit", "-m", "prepared baseline"]);
    git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
    const ran = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], { cwd: root, encoding: "utf8", timeout: 120000 });
    const out = String(ran.stdout) + String(ran.stderr);
    assert.doesNotMatch(out, /product source changed without adding or updating an automated test/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

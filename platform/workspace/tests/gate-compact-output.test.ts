import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { attachProductGate } from "../src/product-gate.ts";

function write(dir: string, name: string, text: string): void {
  mkdirSync(join(dir, name, ".."), { recursive: true });
  writeFileSync(join(dir, name), text);
}

test("a failing gate prints a compact summary and names the failing test, file and rule", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-gate-compact-"));
  try {
    write(root, "package.json", JSON.stringify({ name: "northwind-orders", scripts: { test: "node --test tests/orders.test.js", start: "node server.js" } }) + "\n");
    write(root, "server.js", "module.exports = {};\n");
    write(root, "tests/orders.test.js", [
      "const { test } = require(\"node:test\");",
      "const assert = require(\"node:assert/strict\");",
      "test(\"orders total includes the delivery fee\", () => {",
      "  console.log(\"noise \".repeat(4000));",
      "  assert.equal(1, 2);",
      "});",
      "",
    ].join("\n"));
    write(root, "Dockerfile", "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nUSER node\nHEALTHCHECK CMD true\nCMD [\"node\", \"server.js\"]\n");
    attachProductGate(root);
    spawnSync("git", ["init", "-b", "main"], { cwd: root });
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: { gate: string } };
    assert.equal(pkg.scripts.gate, "node scripts/trio-product-gate.mjs");
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const ran = spawnSync("npm", ["run", "gate"], { cwd: root, encoding: "utf8", timeout: 120000, env });
    const output = String(ran.stdout || "") + String(ran.stderr || "");
    assert.notEqual(ran.status, 0, output);
    assert.match(output, /trio-product-gate: summary/);
    assert.match(output, /fail tests/);
    assert.match(output, /orders total includes the delivery fee/);
    assert.match(output, /tests\/orders\.test\.js/);
    assert.match(output, /failing items:/);
    const logLine = output.split(/\r?\n/).find((line) => line.startsWith("full log: "));
    assert.ok(logLine, output);
    const logPath = logLine.slice("full log: ".length).trim();
    assert.equal(existsSync(logPath), true, logPath);
    const full = readFileSync(logPath, "utf8");
    assert.ok(full.length > 1500, String(full.length));
    const items = output.slice(output.indexOf("failing items:"));
    assert.ok(items.length <= 1800, "failing items were " + items.length + " characters\n" + output.slice(0, 2000));
    assert.ok(output.length < full.length, "compact output should be shorter than the full log");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a refusal message carrying gate output stays under the cap", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-gate-refusal-"));
  try {
    write(root, "package.json", JSON.stringify({ name: "northwind-orders", scripts: { test: "node --test tests/orders.test.js", start: "node server.js" } }) + "\n");
    write(root, "server.js", "module.exports = {};\n");
    write(root, "tests/orders.test.js", [
      "const { test } = require(\"node:test\");",
      "const assert = require(\"node:assert/strict\");",
      "test(\"orders total includes the delivery fee\", () => {",
      "  console.log(\"noise \".repeat(4000));",
      "  assert.equal(1, 2);",
      "});",
      "",
    ].join("\n"));
    write(root, "Dockerfile", "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nUSER node\nHEALTHCHECK CMD true\nCMD [\"node\", \"server.js\"]\n");
    attachProductGate(root);
    spawnSync("git", ["init", "-b", "main"], { cwd: root });
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const ran = spawnSync("npm", ["run", "gate"], { cwd: root, encoding: "utf8", timeout: 120000, env });
    const output = String(ran.stdout || "") + String(ran.stderr || "");
    const refusal = "The deterministic gates failed. Read the raw failure output below, inspect the relevant files, and fix the cause.\n\n" + output;
    assert.notEqual(ran.status, 0, output);
    assert.match(refusal, /orders total includes the delivery fee/);
    assert.match(refusal, /tests\/orders\.test\.js/);
    assert.ok(refusal.length <= 2200, "refusal was " + refusal.length + " characters");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

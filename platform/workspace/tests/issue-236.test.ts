import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { bootProductHttp } from "../src/product-gate.ts";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("bootProductHttp runs scripts.start through npm so a node_modules/.bin binary and PORT expansion work", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-236-boot-"));
  const savedNodeEnv = process.env.NODE_ENV;
  try {
    mkdirSync(join(checkout, "node_modules", ".bin"), { recursive: true });
    writeFileSync(
      join(checkout, "package.json"),
      `${JSON.stringify({ name: "boot-236", private: true, scripts: { start: "fake-bin --port ${PORT:-3000}" } })}\n`,
    );
    const bin = join(checkout, "node_modules", ".bin", "fake-bin");
    writeFileSync(
      bin,
      `#!/usr/bin/env node
const { createServer } = require("node:http");
const { writeFileSync } = require("node:fs");
const portFlag = process.argv.indexOf("--port");
const port = Number(portFlag >= 0 ? process.argv[portFlag + 1] : process.env.PORT);
writeFileSync("boot-pid.txt", String(process.pid));
writeFileSync("boot-env.txt", process.env.NODE_ENV === undefined ? "unset" : process.env.NODE_ENV);
writeFileSync("boot-port.txt", String(port));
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
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end("<!doctype html><html lang='en'><head><meta name='viewport' content='width=device-width, initial-scale=1'><title>Lookup</title></head><body><main><h1>Lookup</h1></main></body></html>");
}).listen(port, "127.0.0.1");
`,
    );
    chmodSync(bin, 0o755);
    process.env.NODE_ENV = "development";
    const booted = await bootProductHttp(checkout);
    assert.equal(booted.ok, true, booted.out);
    assert.match(booted.out, /GET \/ HTTP 200/);
    assert.match(booted.out, /GET \/health HTTP 200/);
    assert.equal(readFileSync(join(checkout, "boot-env.txt"), "utf8"), "unset");
    const port = Number(readFileSync(join(checkout, "boot-port.txt"), "utf8"));
    assert.equal(Number.isInteger(port) && port > 0, true, String(port));
    const pid = Number(readFileSync(join(checkout, "boot-pid.txt"), "utf8"));
    assert.equal(Number.isInteger(pid) && pid > 0, true);
    const deadline = Date.now() + 3000;
    while (alive(pid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(alive(pid), false);
  } finally {
    if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = savedNodeEnv;
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("bootProductHttp returns a failed check when the start binary cannot be spawned", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-236-enoent-"));
  const savedPath = process.env.PATH;
  try {
    writeFileSync(
      join(checkout, "package.json"),
      `${JSON.stringify({ name: "boot-236-missing", private: true, scripts: { start: "missing-bin-236" } })}\n`,
    );
    process.env.PATH = join(checkout, "no-bin");
    const booted = await bootProductHttp(checkout);
    assert.equal(booted.ok, false, booted.out);
    assert.match(booted.out, /Fix: failed to start product server:/);
    assert.match(booted.out, /ENOENT/);
  } finally {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("bootProductHttp still boots a server module when scripts.start is absent", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-236-fallback-"));
  try {
    writeFileSync(join(checkout, "package.json"), `${JSON.stringify({ name: "boot-236-fallback", private: true })}\n`);
    writeFileSync(
      join(checkout, "server.js"),
      `const { createServer } = require("node:http");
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
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end("<!doctype html><html lang='en'><head><meta name='viewport' content='width=device-width, initial-scale=1'><title>Lookup</title></head><body><main><h1>Lookup</h1></main></body></html>");
}).listen(port, "127.0.0.1");
`,
    );
    const booted = await bootProductHttp(checkout);
    assert.equal(booted.ok, true, booted.out);
    assert.equal(existsSync(join(checkout, "server.js")), true);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

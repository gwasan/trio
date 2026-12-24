import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { dirname, join } from "node:path";

import { probeDeployment } from "../../template/app/deploy/app-stack.mjs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../..");
const config = join(root, "trio.config.yaml");

function listen(handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  return once(server, "listening").then(() => {
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    return { server, port };
  });
}

function healthy(request, response) {
  if (request.method === "POST" && request.url === "/agent/round-trip") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: "ok", reply: "ready" }));
    return;
  }
  if (request.url?.startsWith("/team/") && request.url.endsWith("/workspace")) {
    response.writeHead(401, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "Unauthorized" }));
    return;
  }
  if (request.url?.startsWith("/team/")) {
    const authorization = request.headers.authorization ?? "";
    if (authorization.startsWith("Basic ")) {
      response.writeHead(401, { "content-type": "text/plain; charset=utf-8", "www-authenticate": 'Basic realm="trio"' });
      response.end("Unauthorized");
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end("<!doctype html><html><body><form method=\"post\"><input id=\"password\" name=\"password\" type=\"password\"></form></body></html>");
    return;
  }
  if (request.url === "/" || /^\/[a-z0-9-]+\/?$/.test(request.url ?? "")) {
    if (request.url !== "/" && request.url?.endsWith("/")) {
      response.writeHead(308, { location: request.url.slice(0, -1) });
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(
      "<!doctype html><html><head><title>Trio</title></head><body><main><h1>Trio</h1><p>Rendered HTML page for smoke verification.</p></main></body></html>",
    );
    return;
  }
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ status: "ok" }));
}

function startSmoke(port, env) {
  const started = Date.now();
  const child = spawn(
    "bash",
    [join(here, "trio-deploy.sh"), "smoke", "--config", config, "--base-url", `http://127.0.0.1:${port}`],
    { cwd: here, env: { ...process.env, ...env } },
  );
  const chunks = [];
  let exitedAt;
  const record = (stream) => (chunk) => {
    chunks.push({ at: Date.now() - started, exited: exitedAt !== undefined, text: chunk.toString("utf8"), stream });
  };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", record("stdout"));
  child.stderr.on("data", record("stderr"));
  const done = once(child, "exit").then(([status]) => {
    exitedAt = Date.now() - started;
    return { status, exitedAt, chunks };
  });
  return { child, chunks, done };
}

function text(chunks, stream) {
  return chunks
    .filter((chunk) => stream === undefined || chunk.stream === stream)
    .map((chunk) => chunk.text)
    .join("");
}

test("smoke prints each check result before the last check finishes", { timeout: 20000 }, async () => {
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const server = await listen((request, response) => {
    if (request.method === "POST" && request.url === "/agent/round-trip") {
      held.then(() => healthy(request, response));
      return;
    }
    healthy(request, response);
  });
  const smoke = startSmoke(server.port, { TRIO_SMOKE_ATTEMPTS: "1" });
  try {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !text(smoke.chunks).includes("pass: support api")) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const before = text(smoke.chunks);
    assert.match(before, /smoke: checking http:\/\/127\.0\.0\.1:/);
    assert.match(before, /pass: payments web ok/);
    assert.match(before, /pass: support api ok/);
    assert.equal(before.includes("agent round trip ok"), false);
    release();
    const result = await smoke.done;
    assert.equal(result.status, 0, text(result.chunks));
    assert.match(text(result.chunks, "stdout"), /pass: agent round trip ok/);
    assert.match(text(result.chunks, "stdout"), /smoke: ok/);
  } finally {
    release();
    smoke.child.kill("SIGKILL");
    server.server.closeAllConnections();
    server.server.close();
  }
});

test("smoke prints a fail line with the status or reason for each failed check", { timeout: 20000 }, async () => {
  const broken = await listen((request, response) => {
    if (request.url === "/orders/api/health") {
      response.writeHead(503, { "content-type": "text/plain" });
      response.end("down");
      return;
    }
    if (request.method === "POST") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ status: "ok", reply: "ready" }));
      return;
    }
    healthy(request, response);
  });
  try {
    const failed = await startSmoke(broken.port, { TRIO_SMOKE_ATTEMPTS: "2", TRIO_SMOKE_INTERVAL: "0" }).done;
    assert.equal(failed.status, 1);
    const out = text(failed.chunks, "stdout");
    const err = text(failed.chunks, "stderr");
    assert.match(out, /^fail: orders api HTTP 503$/m);
    assert.match(out, /^pass: orders web ok$/m);
    assert.match(out, /smoke: attempt 1 failed\. Retrying in 0s\./);
    assert.match(err, /smoke: failed after 2 of 2 attempts\./);
    assert.match(err, /^Fix: the smoke test failed\./m);
  } finally {
    broken.server.close();
  }

  const closed = await listen(healthy);
  const port = closed.port;
  await new Promise((resolve) => closed.server.close(resolve));
  const refused = await startSmoke(port, { TRIO_SMOKE_ATTEMPTS: "1" }).done;
  assert.equal(refused.status, 1);
  assert.match(text(refused.chunks, "stdout"), /^fail: payments web connection refused$/m);
  assert.match(text(refused.chunks, "stdout"), /^fail: agent round trip connection refused$/m);
});

test("smoke stops at its overall timeout with a summary and a Fix line", { timeout: 30000 }, async () => {
  const hung = await listen(() => {});
  try {
    const result = await startSmoke(hung.port, {
      TRIO_SMOKE_ATTEMPTS: "60",
      TRIO_SMOKE_INTERVAL: "10",
      TRIO_SMOKE_TIMEOUT: "4",
      TRIO_SMOKE_REQUEST_TIMEOUT: "30",
    }).done;
    assert.equal(result.status, 1);
    assert.ok(result.exitedAt < 12000, `took ${result.exitedAt}ms`);
    const early = result.chunks.filter((chunk) => !chunk.exited).map((chunk) => chunk.text).join("");
    assert.match(early, /smoke: checking/);
    assert.match(early, /smoke: attempt 1 of 60/);
    assert.match(text(result.chunks, "stderr"), /smoke: failed\. The checks did not pass within 4s\./);
    assert.match(text(result.chunks, "stderr"), /^Fix: the smoke test timed out\./m);
  } finally {
    hung.server.closeAllConnections();
    hung.server.close();
  }
});

test("a request that never answers fails that check as timed out", { timeout: 20000 }, async () => {
  const hung = await listen((request, response) => {
    if (request.url === "/catalog/health") return;
    healthy(request, response);
  });
  try {
    const result = await startSmoke(hung.port, { TRIO_SMOKE_ATTEMPTS: "1", TRIO_SMOKE_REQUEST_TIMEOUT: "1" }).done;
    assert.equal(result.status, 1);
    assert.match(text(result.chunks, "stdout"), /^fail: catalog web timed out$/m);
    assert.match(text(result.chunks, "stdout"), /^pass: catalog api ok$/m);
  } finally {
    hung.server.closeAllConnections();
    hung.server.close();
  }
});

test("a connection reset during the TLS handshake is reported as a TLS error", async () => {
  const reset = Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("Client network socket disconnected before secure TLS connection was established"), {
      code: "ECONNRESET",
    }),
  });
  const checks = await probeDeployment({
    baseUrl: "https://127.0.0.1:9",
    teams: ["payments"],
    fetchImpl: async () => {
      throw reset;
    },
  });
  assert.deepEqual(
    checks.map((check) => check.detail),
    ["TLS error", "TLS error", "TLS error", "TLS error", "TLS error", "TLS error", "TLS error", "TLS error"],
  );
});

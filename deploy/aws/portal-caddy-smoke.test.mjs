import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { probeDeployment, renderStack, smokeChecklist, smokeProblems } from "../../template/app/deploy/app-stack.mjs";
import { startPortal } from "../../template/app/deploy/portal.mjs";

function listen(handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  return once(server, "listening").then(() => {
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    return { server, port };
  });
}

test("renderStack routes both /<team> and /<team>/*, deploys portal at /, and mounts passwords.json read-only", () => {
  const rendered = renderStack({
    appName: "demo-app",
    teams: ["payments", "order-ops"],
    host: "13-55-44-133.sslip.io",
    region: "ap-southeast-2",
    modelId: "openai.gpt-oss-20b-1:0",
  });

  // Caddyfile: API first, then matcher for BOTH /<team> and /<team>/*, then fallback to portal:8080
  assert.match(rendered.caddyfile, /handle \/agent\/\* \{\s+reverse_proxy agent:8090/);
  assert.match(rendered.caddyfile, /@team_payments path \/payments \/payments\/\*/);
  assert.match(rendered.caddyfile, /handle @team_payments \{\s+reverse_proxy payments-web:3000/);
  assert.match(rendered.caddyfile, /@team_order_ops path \/order-ops \/order-ops\/\*/);
  assert.match(rendered.caddyfile, /handle @team_order_ops \{\s+reverse_proxy order-ops-web:3000/);
  const lastTeamAt = rendered.caddyfile.indexOf("reverse_proxy order-ops-web:3000");
  const portalAt = rendered.caddyfile.indexOf("reverse_proxy portal:8080");
  assert.ok(lastTeamAt > 0 && portalAt > lastTeamAt, "portal fallback must follow team routes");

  // Compose: portal service, healthcheck, passwords mount, caddy depends_on portal
  assert.match(rendered.compose, /^  portal:$/m);
  assert.match(rendered.compose, /dockerfile: portal\.Dockerfile/);
  assert.match(rendered.compose, /TRIO_TEAMS: payments,order-ops/);
  assert.match(rendered.compose, /TRIO_TEAM_PASSWORDS_FILE: \/run\/trio\/passwords\.json/);
  assert.match(rendered.compose, /- \/var\/lib\/trio\/passwords\.json:\/run\/trio\/passwords\.json:ro/);
  assert.match(rendered.compose, /http:\/\/127\.0\.0\.1:8080\/health/);
  assert.match(rendered.compose, /depends_on:[\s\S]*portal:\s+condition: service_healthy/);

  // Reserved team names rejected
  assert.throws(
    () =>
      renderStack({
        appName: "demo-app",
        teams: ["portal"],
        host: "13-55-44-133.sslip.io",
        region: "ap-southeast-2",
        modelId: "openai.gpt-oss-20b-1:0",
      }),
    /Fix:/,
  );
  assert.throws(
    () =>
      renderStack({
        appName: "demo-app",
        teams: ["team"],
        host: "13-55-44-133.sslip.io",
        region: "ap-southeast-2",
        modelId: "openai.gpt-oss-20b-1:0",
      }),
    /Fix:/,
  );
});

test("portal serves /, /health, and enforces team password login on /team/<team> from passwords.json", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-portal-test-"));
  const passwordsFile = join(dir, "passwords.json");
  const secret = "s3cr3t-payments-pw-999";
  writeFileSync(passwordsFile, JSON.stringify({ payments: secret, orders: "orders-pw-111" }), { mode: 0o600 });

  const server = startPortal(0, {
    host: "127.0.0.1",
    appName: "demo-app",
    teams: ["payments", "orders"],
    passwordsFile,
  });
  if (!server.listening) await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const base = "http://127.0.0.1:" + port;

  try {
    const health = await fetch(base + "/health");
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok", role: "portal" });

    const home = await fetch(base + "/");
    assert.equal(home.status, 200);
    assert.match(home.headers.get("content-type") ?? "", /text\/html/i);
    const homeHtml = await home.text();
    assert.ok(homeHtml.length > 100);
    assert.match(homeHtml, /href="\/payments"/);
    assert.match(homeHtml, /href="\/team\/payments"/);
    assert.equal(homeHtml.includes(secret), false);

    // Unauthenticated browser GET /team/payments -> 200 login form, no console 401
    const unauth = await fetch(base + "/team/payments", { redirect: "manual" });
    assert.equal(unauth.status, 200);
    const unauthHtml = await unauth.text();
    assert.match(unauthHtml, /<form/i);
    assert.match(unauthHtml, /password/i);
    assert.equal(unauthHtml.includes(secret), false);
    assert.equal(unauth.headers.get("www-authenticate"), null);

    // Wrong Basic Auth -> 401
    const wrongBasic = await fetch(base + "/team/payments", {
      headers: { authorization: "Basic " + Buffer.from("payments:wrong").toString("base64") },
    });
    assert.equal(wrongBasic.status, 401);

    // Valid Basic Auth -> 200
    const goodBasic = await fetch(base + "/team/payments", {
      headers: { authorization: "Basic " + Buffer.from("payments:" + secret).toString("base64") },
    });
    assert.equal(goodBasic.status, 200);
    const basicHtml = await goodBasic.text();
    assert.match(basicHtml, /href="\/payments"/);
    assert.equal(basicHtml.includes(secret), false);

    // Form POST login -> 303 + session cookie -> 200
    const formPost = await fetch(base + "/team/payments", {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "password=" + encodeURIComponent(secret),
    });
    assert.equal(formPost.status, 200);
    const setCookie = formPost.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /trio_payments=/);
    const cookieHeader = setCookie.split(";")[0];
    const withCookie = await fetch(base + "/team/payments", { headers: { cookie: cookieHeader } });
    assert.equal(withCookie.status, 200);
    assert.equal((await withCookie.text()).includes(secret), false);

    // Unknown team -> 404
    const unknown = await fetch(base + "/team/unknown");
    assert.equal(unknown.status, 404);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("probeDeployment rejects HTTP 200 empty content-length: 0 pages and follows /<team>/ -> /<team> redirects", async () => {
  const html =
    "<!doctype html><html><head><title>Team</title></head><body><main><h1>Accounts</h1><p>Live rendered application page.</p></main></body></html>";

  // 1. Blank white screen (HTTP 200 content-length: 0) MUST fail smoke
  const blank = await listen((request, response) => {
    if (request.method === "POST" && request.url === "/agent/round-trip") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ status: "ok", reply: "ready" }));
      return;
    }
    if (request.url === "/accounts/health" || request.url === "/accounts/api/health") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (request.url === "/accounts/") {
      response.writeHead(308, { location: "/accounts" });
      response.end();
      return;
    }
    if (request.url === "/team/accounts") {
      response.writeHead(401, { "content-type": "text/html" });
      response.end("Unauthorized");
      return;
    }
    // Both / and /accounts return Caddy's empty 200 content-length: 0
    response.writeHead(200, { "content-length": "0" });
    response.end();
  });

  // 2. Fixed server: / returns HTML, /accounts/ 308 -> /accounts returns HTML, /team/accounts returns 401
  const fixed = await listen((request, response) => {
    if (request.method === "POST" && request.url === "/agent/round-trip") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ status: "ok", reply: "ready" }));
      return;
    }
    if (request.url === "/accounts/health" || request.url === "/accounts/api/health") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (request.url === "/accounts/") {
      response.writeHead(308, { location: "/accounts" });
      response.end();
      return;
    }
    if (request.url === "/" || request.url === "/accounts") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(html);
      return;
    }
    if (request.url === "/team/accounts") {
      const authorization = request.headers.authorization ?? "";
      if (authorization.startsWith("Basic ")) {
        response.writeHead(401, { "content-type": "text/plain; charset=utf-8", "www-authenticate": 'Basic realm="trio"' });
        response.end("Unauthorized");
        return;
      }
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end("<!doctype html><html><body><form method=\"post\"><input name=\"password\" type=\"password\"></form></body></html>");
      return;
    }
    response.writeHead(404);
    response.end();
  });

  try {
    const blankChecks = await probeDeployment({ baseUrl: "http://127.0.0.1:" + blank.port, teams: ["accounts"], fetchImpl: fetch });
    const blankProblems = smokeProblems(blankChecks);
    assert.ok(blankProblems.some((p) => p.includes("portal home")), "expected portal home failure: " + blankProblems);
    assert.ok(blankProblems.some((p) => p.includes("accounts page")), "expected accounts page failure: " + blankProblems);

    const fixedChecks = await probeDeployment({ baseUrl: "http://127.0.0.1:" + fixed.port, teams: ["accounts"], fetchImpl: fetch });
    assert.deepEqual(smokeProblems(fixedChecks), []);
    assert.ok(smokeChecklist(["accounts"]).some((line) => line.includes("GET / for the portal home page")));
    assert.ok(smokeChecklist(["accounts"]).some((line) => line.includes("GET /accounts/ for the accounts page")));
    assert.ok(smokeChecklist(["accounts"]).some((line) => line.includes("GET /team/accounts for the accounts login page")));
  } finally {
    blank.server.close();
    fixed.server.close();
  }
});

import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";

import { probeDeployment, renderStack, smokeChecklist, smokeProblems } from "../../template/app/deploy/app-stack.mjs";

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
  assert.match(rendered.compose, /context: \.\.\n      dockerfile: deploy\/portal\.Dockerfile/);
  assert.match(rendered.compose, /TRIO_APP_ROOT: \/opt\/trio/);
  assert.match(rendered.compose, /- \/opt\/trio:\/opt\/trio:ro/);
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
    if (request.url === "/team/accounts/workspace") {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "Unauthorized" }));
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

test("a login-only portal fails smoke with or without the team passwords", async () => {
  const stub = await listen((request, response) => {
    if (request.url === "/team/accounts") {
      const basic = (request.headers.authorization ?? "").startsWith("Basic ");
      const wrong = request.headers.authorization === "Basic dHJpbzp3cm9uZw==";
      response.writeHead(wrong ? 401 : 200, { "content-type": "text/html; charset=utf-8" });
      response.end(basic ? "Signed in to accounts." : '<form><input name="password" type="password"></form>');
      return;
    }
    response.writeHead(404);
    response.end("Not found");
  });
  try {
    for (const [passwords, label] of [
      [undefined, "accounts workspace gate failed. HTTP 404 (expected 401)"],
      [{ accounts: "stub-password" }, "accounts workspace failed. HTTP 404 (expected 200)"],
    ]) {
      const checks = await probeDeployment({ baseUrl: "http://127.0.0.1:" + stub.port, teams: ["accounts"], passwords, fetchImpl: fetch });
      const problems = smokeProblems(checks);
      assert.ok(problems.includes("Fix: " + label), problems.join("\n"));
      assert.equal(problems.join("\n").includes("stub-password"), false);
    }
  } finally {
    stub.server.close();
  }
});

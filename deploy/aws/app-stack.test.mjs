import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import fc from "fast-check";

import { credentialProblem } from "./aws-credentials.mjs";
import { destroyDecision } from "./destroy-confirm.mjs";
import { deployGitUrlHonored, reservedGitUrl } from "./git-preflight.mjs";
import { loadConfig } from "./read-config.mjs";
import { startAgent } from "../../template/app/deploy/agent.mjs";
import {
  bootComposeFile,
  nextConfigSource,
  probeDeployment,
  readStackInputs,
  renderStack,
  shapeProblems,
  smokeChecklist,
  smokeProblems,
  sshCidrProblem,
} from "../../template/app/deploy/app-stack.mjs";
import { converse, credentialsFromImds, sha256Hex, signBedrockRequest } from "../../template/app/deploy/bedrock.mjs";
import { caddyImage, nodeImage } from "../../template/app/deploy/images.mjs";

const SEED = 20261216;
const RUNS = 100;
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../..");
const deployDir = join(root, "template/app/deploy");
const teams = ["payments", "orders", "catalog", "accounts", "support"];
const goodShape = {
  instance_type: "t4g.medium",
  architecture: "arm64",
  root_volume_gb: 30,
  budget_enabled: false,
};

function serviceNames(yaml) {
  const names = [];
  let inServices = false;
  for (const line of yaml.split("\n")) {
    if (line === "services:") {
      inServices = true;
      continue;
    }
    if (line === "volumes:") inServices = false;
    if (!inServices) continue;
    const match = /^  ([a-z0-9-]+):$/.exec(line);
    if (match?.[1] !== undefined) names.push(match[1]);
  }
  return names;
}

function publishedPorts(yaml) {
  const ports = [];
  let inPorts = false;
  for (const line of yaml.split("\n")) {
    if (/^    ports:\s*$/.test(line)) {
      inPorts = true;
      continue;
    }
    if (inPorts && /^\s+- /.test(line)) {
      ports.push(line.replace(/^\s+- /, "").replaceAll('"', ""));
      continue;
    }
    if (inPorts && line.trim() !== "") inPorts = false;
  }
  return ports;
}

function runScript(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", args, { cwd: here, env: { ...process.env, ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function listen(handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  return once(server, "listening").then(() => {
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    return { server, port };
  });
}

const teamChar = fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789");
const teamArb = fc
  .tuple(fc.constantFrom(..."abcdefghij"), fc.array(teamChar, { minLength: 0, maxLength: 8 }))
  .map(([head, tail]) => `${head}${tail.join("")}`)
  .filter((name) => name !== "agent" && name !== "caddy");

test("the checked-in deploy shape stays a t4g.medium and the five demo teams", () => {
  assert.equal(SEED, 20261216);
  assert.ok(RUNS >= 100);
  const config = loadConfig(readFileSync(join(root, "trio.config.yaml"), "utf8"));
  assert.deepEqual(shapeProblems(config), []);
  assert.equal(config.ssh_cidr, "");
  assert.equal(config.region, "ap-southeast-2");
  assert.deepEqual(config.teams, teams);
  const inputs = readStackInputs(readFileSync(join(root, "trio.config.yaml"), "utf8"));
  assert.deepEqual(inputs.teams, teams);
  assert.equal(inputs.models[0], "openai.gpt-oss-20b-1:0");
  const template = readStackInputs(readFileSync(join(root, "template/app/trio.config.yaml"), "utf8"));
  assert.deepEqual(template.teams, []);
  assert.deepEqual(
    shapeProblems({
      instance_type: template.instanceType,
      architecture: template.architecture,
      root_volume_gb: template.rootVolumeGb,
      budget_enabled: template.budgetEnabled,
    }),
    [],
  );
  assert.equal(template.sshCidr, "");
});

test("an app with render-stack boots the generated compose, and the framework keeps its own", () => {
  assert.equal(bootComposeFile(["deploy/render-stack.mjs", "deploy/compose.yaml"]), "deploy/stack.compose.yaml");
  assert.equal(bootComposeFile(["deploy/aws/compose.yaml"]), "deploy/aws/compose.yaml");
  assert.equal(bootComposeFile(["deploy/compose.yaml"]), "deploy/compose.yaml");
});

test("the rendered stack publishes only 80 and 443 and routes every team's web and api", () => {
  const rendered = renderStack({
    appName: "trio-app",
    teams,
    host: "203-0-113-10.sslip.io",
    region: "ap-southeast-2",
    modelId: "openai.gpt-oss-20b-1:0",
    acme: "",
  });
  assert.deepEqual(publishedPorts(rendered.compose), ["80:80", "443:443"]);
  assert.deepEqual(
    serviceNames(rendered.compose).sort(),
    [...teams.flatMap((team) => [`${team}-api`, `${team}-web`]), "agent", "caddy", "portal"].sort(),
  );
  assert.equal(rendered.compose.includes("AWS_ACCESS_KEY_ID"), false);
  assert.equal(rendered.compose.includes("AWS_SECRET_ACCESS_KEY"), false);
  assert.equal(rendered.compose.includes("docker.io"), false);
  assert.equal(rendered.compose.includes(caddyImage), true);
  for (const team of teams) {
    const matcher = `@team_${team.replaceAll("-", "_")}`;
    const apiAt = rendered.caddyfile.indexOf(`handle_path /${team}/api/*`);
    const pathAt = rendered.caddyfile.indexOf(`${matcher} path /${team} /${team}/*`);
    const webAt = rendered.caddyfile.indexOf(`handle ${matcher} {`);
    assert.ok(apiAt >= 0 && pathAt > apiAt && webAt > pathAt);
    assert.equal(rendered.compose.includes(`http://127.0.0.1:3000/${team}/health`), true);
  }
  assert.equal(rendered.caddyfile.includes("reverse_proxy portal:8080"), true);
  assert.deepEqual(smokeChecklist(teams).slice(1, 7), [
    "GET / for the portal home page (HTML)",
    "GET /payments/health for the payments web",
    "GET /payments/api/health for the payments api",
    "GET /payments/ for the payments page (HTML)",
    "GET /team/payments for the payments login page (HTTP 200)",
    "GET /team/payments with Basic Auth for the payments login gate (HTTP 401)",
  ]);
  assert.equal(smokeChecklist(teams).at(-1)?.includes("Bedrock round trip"), true);
});

test("next base path is the team path and the config does not read the environment", () => {
  const source = nextConfigSource("payments", "/payments");
  assert.equal(source.includes('basePath: "/payments"'), true);
  assert.equal(source.includes("process.env"), false);
  assert.throws(() => nextConfigSource("payments", "/orders"), /Fix:/);
  assert.throws(
    () =>
      renderStack({
        appName: "trio-app",
        teams: [],
        host: "203-0-113-10.sslip.io",
        region: "ap-southeast-2",
        modelId: "openai.gpt-oss-20b-1:0",
      }),
    /Fix:/,
  );
});

test("the module declares one instance and no load balancer, NAT, database, or extra disk", () => {
  const banned = [
    "aws_lb",
    "aws_lb_listener",
    "aws_nat_gateway",
    "aws_db_instance",
    "aws_ebs_volume",
    "aws_efs_file_system",
    "aws_elasticache_cluster",
  ];
  const text = readdirSync(here)
    .filter((name) => name.endsWith(".tf"))
    .map((name) => readFileSync(join(here, name), "utf8"))
    .join("\n");
  for (const type of banned) assert.equal(text.includes(`resource "${type}"`), false, type);
  assert.equal(text.split('resource "aws_instance"').length - 1, 1);
  assert.equal(text.split('resource "aws_eip"').length - 1, 1);
});

test("app images use the pinned no-login node mirror and user-data renders that stack", () => {
  const userData = readFileSync(join(here, "user-data.sh.tftpl"), "utf8");
  assert.equal(userData.includes(nodeImage), true);
  assert.equal(userData.includes("deploy/render-stack.mjs"), true);
  assert.equal(userData.includes("deploy/stack.compose.yaml"), true);
  for (const name of ["web.Dockerfile", "api.Dockerfile", "agent.Dockerfile", "portal.Dockerfile"]) {
    const text = readFileSync(join(deployDir, name), "utf8");
    assert.equal(text.startsWith(`FROM ${nodeImage}\n`), true);
    assert.equal(text.includes("docker.io"), false);
  }
});

test("SSH stays closed for an empty CIDR and rejects the whole internet", () => {
  assert.equal(sshCidrProblem(""), undefined);
  assert.match(sshCidrProblem("0.0.0.0/0") ?? "", /0\.0\.0\.0\/0/);
  assert.equal(sshCidrProblem("203.0.113.4/32"), undefined);
  assert.match(sshCidrProblem("10.0.0.1/16") ?? "", /network address/);
});

test("a larger instance, extra disk, or a new budget is refused", () => {
  assert.deepEqual(shapeProblems(goodShape), []);
  assert.equal(shapeProblems({ ...goodShape, instance_type: "t4g.large" }).length, 1);
  assert.equal(shapeProblems({ ...goodShape, architecture: "x86_64" }).length, 1);
  assert.equal(shapeProblems({ ...goodShape, root_volume_gb: 31 }).length, 1);
  assert.equal(shapeProblems({ ...goodShape, budget_enabled: true }).length, 1);
});

test("property: ssh CIDRs, the instance shape, and the rendered ports", async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 0, max: 255 }), async (last) => {
      assert.equal(sshCidrProblem(`203.0.113.${last}/32`), undefined);
      return true;
    }),
    { seed: SEED, numRuns: RUNS },
  );
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 1, max: 255 }), async (second, host) => {
      assert.equal(sshCidrProblem(`10.${second}.0.0/16`), undefined);
      assert.notEqual(sshCidrProblem(`10.${second}.0.${host}/16`), undefined);
      return true;
    }),
    { seed: SEED, numRuns: RUNS },
  );
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom("t4g.large", "t4g.small", "t3.medium", "m7g.medium", "t4g.nano"),
      fc.integer({ min: 31, max: 100 }),
      async (instanceType, disk) => {
        assert.notEqual(shapeProblems({ ...goodShape, instance_type: instanceType }).length, 0);
        assert.notEqual(shapeProblems({ ...goodShape, root_volume_gb: disk }).length, 0);
        return true;
      },
    ),
    { seed: SEED, numRuns: RUNS },
  );
  await fc.assert(
    fc.asyncProperty(fc.uniqueArray(teamArb, { minLength: 1, maxLength: 5 }), async (names) => {
      const rendered = renderStack({
        appName: "trio-app",
        teams: names,
        host: "203-0-113-10.sslip.io",
        region: "ap-southeast-2",
        modelId: "openai.gpt-oss-20b-1:0",
      });
      assert.deepEqual(publishedPorts(rendered.compose), ["80:80", "443:443"]);
      assert.deepEqual(
        serviceNames(rendered.compose).sort(),
        [...names.flatMap((team) => [`${team}-api`, `${team}-web`]), "agent", "caddy", "portal"].sort(),
      );
      assert.equal(rendered.compose.includes("AWS_ACCESS_KEY_ID"), false);
      assert.equal(rendered.compose.includes("AWS_SECRET_ACCESS_KEY"), false);
      for (const team of names) {
        const matcher = `@team_${team.replaceAll("-", "_")}`;
        const apiAt = rendered.caddyfile.indexOf(`handle_path /${team}/api/*`);
        const pathAt = rendered.caddyfile.indexOf(`${matcher} path /${team} /${team}/*`);
        const webAt = rendered.caddyfile.indexOf(`handle ${matcher} {`);
        assert.ok(apiAt >= 0 && pathAt > apiAt && webAt > pathAt);
      }
      assert.equal(rendered.caddyfile.includes("reverse_proxy portal:8080"), true);
      return true;
    }),
    { seed: SEED, numRuns: RUNS },
  );
});

test("property: smoke reports the failed web, api, and round trip and does not echo a secret", async () => {
  const secretArb = fc.stringMatching(/^[a-z0-9]{8,16}$/).map((value) => `credential-${value}`);
  await fc.assert(
    fc.asyncProperty(
      fc
        .uniqueArray(teamArb, { minLength: 1, maxLength: 4 })
        .chain((names) =>
          fc.record({
            names: fc.constant(names),
            downWeb: fc.subarray(names),
            downApi: fc.subarray(names),
            tripOk: fc.boolean(),
            secret: secretArb,
            asJson: fc.boolean(),
          }),
        ),
      async (value) => {
        const downWeb = new Set(value.downWeb);
        const downApi = new Set(value.downApi);
        const fetchImpl = async (url, init) => {
          const path = new URL(url).pathname;
          const body = value.asJson ? JSON.stringify({ message: value.secret }) : value.secret;
          const failed = {
            ok: false,
            status: 500,
            text: async () => body,
          };
          const htmlPage = (title) => ({
            ok: true,
            status: 200,
            headers: new Headers({ "content-type": "text/html; charset=utf-8" }),
            text: async () =>
              `<!doctype html><html><head><title>${title}</title></head><body><main><h1>${title}</h1><p>Rendered page content for smoke verification.</p></main></body></html>`,
          });
          if (path === "/") return htmlPage("portal");
          if (path === "/agent/round-trip") {
            if (!value.tripOk) return failed;
            return { ok: true, status: 200, text: async () => JSON.stringify({ status: "ok", reply: "ready" }) };
          }
          if (value.names.some((team) => path === `/${team}/` || path === `/${team}`)) return htmlPage(path);
          if (value.names.some((team) => path === `/team/${team}/workspace`)) return { ok: false, status: 401, text: async () => "Unauthorized" };
          if (value.names.some((team) => path === `/team/${team}`)) {
            const authorization = init?.headers?.authorization ?? "";
            if (String(authorization).startsWith("Basic ")) {
              return { ok: false, status: 401, text: async () => "Unauthorized" };
            }
            return {
              ok: true,
              status: 200,
              headers: new Headers({ "content-type": "text/html; charset=utf-8" }),
              text: async () => "<!doctype html><html><body><form><input name=\"password\" type=\"password\"></form></body></html>",
            };
          }
          const web = value.names.find((team) => path === `/${team}/health`);
          const api = value.names.find((team) => path === `/${team}/api/health`);
          const team = web ?? api;
          if (team === undefined) return failed;
          if ((web !== undefined && downWeb.has(team)) || (api !== undefined && downApi.has(team))) return failed;
          return { ok: true, status: 200, text: async () => JSON.stringify({ status: "ok" }) };
        };
        const checks = await probeDeployment({
          baseUrl: "http://127.0.0.1:9",
          teams: value.names,
          fetchImpl,
        });
        const problems = smokeProblems(checks);
        const expected = [
          ...value.downWeb.map((team) => `${team} web`),
          ...value.downApi.map((team) => `${team} api`),
          ...(value.tripOk ? [] : ["agent round trip"]),
        ];
        assert.equal(problems.length, expected.length);
        for (const label of expected) {
          assert.equal(problems.filter((problem) => problem.includes(label)).length, 1);
        }
        for (const problem of problems) assert.equal(problem.includes(value.secret), false);
        for (const check of checks) assert.equal(check.detail.includes(value.secret), false);
        return true;
      },
    ),
    { seed: SEED, numRuns: RUNS },
  );
});

test("property: a Bedrock error does not echo the instance-role secret", async () => {
  const secretArb = fc.stringMatching(/^[a-z0-9]{8,20}$/).map((value) => `secret-${value}`);
  const tokenArb = fc.stringMatching(/^[a-z0-9]{8,20}$/).map((value) => `token-${value}`);
  await fc.assert(
    fc.asyncProperty(secretArb, tokenArb, fc.string({ minLength: 1, maxLength: 40 }), async (secret, token, message) => {
      const signed = signBedrockRequest({
        region: "ap-southeast-2",
        modelId: "openai.gpt-oss-20b-1:0",
        body: JSON.stringify({ messages: [{ role: "user", content: [{ text: message }] }] }),
        credentials: { accessKeyId: "TESTACCESSKEY00000001", secretAccessKey: secret, sessionToken: token },
        now: new Date("2026-12-17T00:00:00.000Z"),
      });
      const encoded = JSON.stringify(signed.headers);
      assert.equal(encoded.includes(secret), false);
      assert.equal(signed.headers.authorization.startsWith("AWS4-HMAC-SHA256 "), true);
      assert.equal(signed.url.includes("openai.gpt-oss-20b-1%3A0"), true);
      await assert.rejects(
        () =>
          converse({
            region: "ap-southeast-2",
            modelId: "openai.gpt-oss-20b-1:0",
            message,
            credentials: { accessKeyId: "TESTACCESSKEY00000001", secretAccessKey: secret, sessionToken: token },
            fetchImpl: async () => {
              throw new Error(`boom ${secret} ${token}`);
            },
            now: new Date("2026-12-17T00:00:00.000Z"),
          }),
        (error) => {
          assert.equal(error instanceof Error, true);
          assert.equal(error.message.includes(secret), false);
          assert.equal(error.message.includes(token), false);
          assert.equal(error.message.startsWith("Fix:"), true);
          return true;
        },
      );
      return true;
    }),
    { seed: SEED, numRuns: RUNS },
  );
  assert.equal(sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
});

test("the agent health check does not call Bedrock, and a failed round trip hides the secret", async () => {
  let calls = 0;
  const secret = "super-secret-value";
  const server = startAgent(0, {
    host: "127.0.0.1",
    secrets: [secret],
    converse: async () => {
      calls += 1;
      if (calls === 1) return "ready";
      throw new Error(`denied ${secret}`);
    },
  });
  if (!server.listening) await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  try {
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok", role: "agent" });
    assert.equal(calls, 0);
    const trip = await fetch(`http://127.0.0.1:${port}/agent/round-trip`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "Reply with the word ready." }),
    });
    assert.equal(trip.status, 200);
    assert.deepEqual(await trip.json(), { status: "ok", reply: "ready" });
    const failed = await fetch(`http://127.0.0.1:${port}/agent/round-trip`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "again" }),
    });
    assert.equal(failed.status, 502);
    const body = await failed.text();
    assert.equal(body.includes(secret), false);
    assert.equal(body.includes("[redacted]"), true);
  } finally {
    server.close();
  }
});

test("instance-role errors do not include the metadata body", async () => {
  const secret = "imds-secret-value";
  await assert.rejects(
    () =>
      credentialsFromImds(async () => ({
        ok: false,
        status: 403,
        text: async () => secret,
        json: async () => ({ SecretAccessKey: secret }),
      })),
    (error) => error instanceof Error && !error.message.includes(secret) && error.message.startsWith("Fix:"),
  );
});

test("smoke against a local server checks every team and does not call tofu", { timeout: 20000 }, async () => {
  const secret = "credential-from-the-body";
  const healthy = await listen((request, response) => {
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
  });
  const broken = await listen((request, response) => {
    response.writeHead(500, { "content-type": "text/plain" });
    response.end(secret);
  });
  try {
    const config = join(root, "trio.config.yaml");
    const passed = await runScript([join(here, "trio-deploy.sh"), "smoke", "--config", config, "--base-url", `http://127.0.0.1:${healthy.port}`], {
      TRIO_SMOKE_ATTEMPTS: "1",
    });
    assert.equal(passed.status, 0, passed.stderr);
    assert.match(passed.stdout, /smoke: ok/);
    assert.match(passed.stdout, /GET \/payments\/health/);
    assert.match(passed.stdout, /POST \/agent\/round-trip/);
    assert.equal(passed.stdout.includes("tofu"), false);
    const failed = await runScript([join(here, "trio-deploy.sh"), "smoke", "--config", config, "--base-url", `http://127.0.0.1:${broken.port}`], {
      TRIO_SMOKE_ATTEMPTS: "1",
    });
    assert.equal(failed.status, 1);
    const output = `${failed.stdout}${failed.stderr}`;
    assert.equal(output.includes(secret), false);
    assert.match(output, /payments web/);
    assert.match(output, /agent round trip/);
  } finally {
    healthy.server.close();
    broken.server.close();
  }
});

test("deploy refuses to start OpenTofu when AWS credentials are missing", async () => {
  const secret = "credential-planted-value";
  const dir = mkdtempSync(join(tmpdir(), "trio-aws-"));
  const credentials = join(dir, "credentials");
  const config = join(dir, "config");
  writeFileSync(credentials, `[other]\naws_secret_access_key = ${secret}\n`);
  writeFileSync(config, `# ${secret}\n`);
  const script = readFileSync(join(here, "trio-deploy.sh"), "utf8");
  const credentialLine = script.indexOf('node "$HERE/aws-credentials.mjs"');
  const installLine = script.indexOf("install_aws_tools");
  const initLine = script.indexOf("init -input=false");
  assert.ok(credentialLine > 0 && credentialLine < installLine && credentialLine < initLine);
  const result = await runScript([join(here, "trio-deploy.sh"), "deploy", "--config", join(root, "trio.config.yaml")], {
    AWS_PROFILE: "",
    AWS_ACCESS_KEY_ID: "",
    AWS_SECRET_ACCESS_KEY: secret,
    AWS_SESSION_TOKEN: "",
    AWS_WEB_IDENTITY_TOKEN_FILE: "",
    AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "",
    AWS_CONTAINER_CREDENTIALS_FULL_URI: "",
    AWS_SHARED_CREDENTIALS_FILE: credentials,
    AWS_CONFIG_FILE: config,
  });
  assert.equal(result.status, 1);
  const output = `${result.stdout}${result.stderr}`;
  assert.match(output, /Fix: set AWS_PROFILE to a profile with credentials\./);
  assert.equal(output.includes(secret), false);
  assert.equal(output.includes("No valid credential sources found"), false);
  assert.equal(output.includes("OpenTofu"), false);
});

test("property: a credential error stays the fixed line and hides the secret", async () => {
  const secretArb = fc.stringMatching(/^[a-z0-9]{8,16}$/).map((value) => `credential-${value}`);
  await fc.assert(
    fc.asyncProperty(secretArb, fc.stringMatching(/^[a-z]{1,12}$/), async (secret, profile) => {
      const named = credentialProblem({
        env: { AWS_PROFILE: profile, AWS_SECRET_ACCESS_KEY: secret },
        credentialsText: `[other]\naws_secret_access_key = ${secret}\n`,
        configText: "",
        webIdentityFileExists: false,
      });
      assert.equal(named, `Error: failed to get shared config profile, ${profile}`);
      assert.equal(named.includes(secret), false);
      const unnamed = credentialProblem({
        env: { AWS_SECRET_ACCESS_KEY: secret },
        credentialsText: `[other]\naws_secret_access_key = ${secret}\n`,
        configText: "",
        webIdentityFileExists: false,
      });
      assert.equal(unnamed, "Fix: set AWS_PROFILE to a profile with credentials.");
      assert.equal(unnamed.includes(secret), false);
      const hidden = credentialProblem({
        env: { AWS_PROFILE: secret, AWS_SECRET_ACCESS_KEY: secret },
        credentialsText: "",
        configText: "",
        webIdentityFileExists: false,
      });
      assert.equal(hidden, "Fix: set AWS_PROFILE to a profile with credentials.");
      assert.equal(hidden.includes(secret), false);
      const ready = credentialProblem({
        env: { AWS_PROFILE: profile, AWS_ACCESS_KEY_ID: "TESTACCESSKEY00000001", AWS_SECRET_ACCESS_KEY: secret },
        credentialsText: "",
        configText: "",
        webIdentityFileExists: false,
      });
      assert.equal(ready, undefined);
      return true;
    }),
    { seed: SEED, numRuns: RUNS },
  );
});

test("destroy without confirmation never invokes tofu", async () => {
  const secret = "credential-planted-value";
  const dir = mkdtempSync(join(tmpdir(), "trio-destroy-"));
  const state = join(dir, "terraform.tfstate");
  const bin = join(dir, "bin");
  const marker = join(dir, "tofu-called");
  mkdirSync(bin);
  writeFileSync(state, `{"secret":"${secret}"}\n`);
  writeFileSync(join(bin, "tofu"), `#!/bin/sh\nprintf '%s\\n' called >> "${marker}"\nexit 99\n`);
  chmodSync(join(bin, "tofu"), 0o755);
  const script = readFileSync(join(here, "trio-deploy.sh"), "utf8");
  const confirmLine = script.indexOf("destroy-confirm.mjs");
  const installLine = script.indexOf("install_aws_tools");
  const tofuLine = script.indexOf('"$TOFU" destroy');
  assert.ok(confirmLine > 0 && confirmLine < installLine && confirmLine < tofuLine);
  const result = await runScript([join(here, "trio-deploy.sh"), "destroy", "--config", join(root, "trio.config.yaml")], {
    TRIO_STATE_FILE: state,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    AWS_SECRET_ACCESS_KEY: secret,
  });
  assert.notEqual(result.status, 0);
  const lines = result.stderr
    .trim()
    .split("\n")
    .filter((line) => line !== "");
  assert.deepEqual(lines, [destroyDecision({ yes: false, tty: false, answer: "" }).message]);
  assert.match(lines[0], /^Fix: /);
  assert.equal(lines[0].includes("\n"), false);
  assert.equal(existsSync(marker), false);
  const output = `${result.stdout}${result.stderr}`;
  assert.equal(output.includes(secret), false);
  assert.equal(output.includes("tofu"), false);
  const empty = await runScript([join(here, "trio-deploy.sh"), "destroy", "--config", join(root, "trio.config.yaml")], {
    TRIO_STATE_FILE: join(dir, "missing.tfstate"),
    PATH: `${bin}:${process.env.PATH ?? ""}`,
  });
  assert.equal(empty.status, 0);
  assert.match(empty.stdout, /No local state and no backend.s3.tf. Nothing to destroy./);
  assert.equal(existsSync(marker), false);
});

test("property: destroy calls tofu only after --yes or a typed yes on a terminal", async () => {
  assert.equal(SEED, 20261216);
  assert.ok(RUNS >= 100);
  const secretArb = fc.stringMatching(/^[a-z0-9]{8,16}$/).map((value) => `credential-${value}`);
  await fc.assert(
    fc.asyncProperty(
      fc.boolean(),
      fc.boolean(),
      fc.oneof(fc.constant("yes"), fc.constant("YES"), fc.constant(""), fc.constant("no"), secretArb),
      async (yes, tty, answer) => {
        const decision = destroyDecision({ yes, tty, answer });
        assert.equal(decision.callTofu, yes || (tty && answer === "yes"));
        if (decision.callTofu) {
          assert.equal(decision.message, "");
        } else {
          assert.equal(decision.message.includes("\n"), false);
          assert.match(decision.message, /^Fix: /);
        }
        if (answer.startsWith("credential-")) assert.equal(decision.message.includes(answer), false);
        return true;
      },
    ),
    { seed: SEED, numRuns: RUNS },
  );
});

function deployConfig(url) {
  const text = readFileSync(join(root, "trio.config.yaml"), "utf8").replace(/^  url:.*$/m, `  url: ${JSON.stringify(url)}`);
  const dir = mkdtempSync(join(tmpdir(), "trio-git-url-"));
  const file = join(dir, "trio.config.yaml");
  writeFileSync(file, text);
  return { dir, file };
}

function commandStub(dir, name, body) {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const file = join(bin, name);
  writeFileSync(file, body);
  chmodSync(file, 0o755);
  return file;
}

function preflightEnv(dir, gitExit) {
  const gitLog = join(dir, "git.log");
  const tofuLog = join(dir, "tofu.log");
  const tofu = commandStub(
    dir,
    "tofu",
    `#!/bin/sh
printf '%s\\n' "$*" >> "$TOFU_LOG"
case "$1" in
  apply|output)
    printf '%s\\n' "Outputs:"
    printf '%s\\n' 'hostname = "app"'
    ;;
esac
exit 0
`,
  );
  commandStub(
    dir,
    "git",
    `#!/bin/sh
printf '%s\\n' "$*" >> "$GIT_LOG"
exit ${gitExit}
`,
  );
  return {
    gitLog,
    tofuLog,
    env: {
      AWS_PROFILE: "",
      AWS_ACCESS_KEY_ID: "TESTACCESSKEY00000001",
      AWS_SECRET_ACCESS_KEY: "credential-planted-value",
      AWS_SESSION_TOKEN: "",
      AWS_WEB_IDENTITY_TOKEN_FILE: "",
      AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "",
      AWS_CONTAINER_CREDENTIALS_FULL_URI: "",
      GIT_LOG: gitLog,
      TOFU_LOG: tofuLog,
      TRIO_TOFU: tofu,
      TRIO_GENERATED_DIR: dir,
      TRIO_STATE_FILE: join(dir, "terraform.tfstate"),
      PATH: `${join(dir, "bin")}:${process.env.PATH ?? ""}`,
    },
  };
}

test("property: a placeholder or unreachable git.url is refused before tofu", async () => {
  assert.equal(SEED, 20261216);
  assert.ok(RUNS >= 100);
  const slug = fc.string({ minLength: 1, maxLength: 8, unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz") });
  const reservedHost = fc.oneof(
    fc.constant("example.invalid"),
    fc.constant("example.com"),
    fc.constant("example.org"),
    fc.constant("example.net"),
    slug.map((name) => `${name}.invalid`),
    slug.map((name) => `${name}.example`),
    slug.map((name) => `${name}.test`),
    slug.chain((name) => fc.constantFrom("example.com", "example.org", "example.net").map((parent) => `${name}.${parent}`)),
  );
  const reservedUrl = reservedHost.chain((host) => slug.map((name) => `https://${host}/${name}.git`));
  const openUrl = slug
    .filter((name) => !reservedGitUrl(`https://${name}.com/a.git`))
    .chain((name) => slug.map((repo) => `https://${name}.com/${repo}.git`));
  await fc.assert(
    fc.property(
      fc.oneof(
        fc.record({ url: reservedUrl, reachable: fc.boolean() }),
        fc.record({ url: openUrl, reachable: fc.constant(false) }),
      ),
      (sample) => {
        assert.equal(deployGitUrlHonored(sample.url, sample.reachable), true);
        return true;
      },
    ),
    { seed: SEED, numRuns: RUNS },
  );
});

test("deploy refuses a placeholder or unreachable git.url before tofu", async () => {
  const script = readFileSync(join(here, "trio-deploy.sh"), "utf8");
  const preflightLine = script.indexOf('node "$HERE/git-preflight.mjs"');
  const installLine = script.indexOf("install_aws_tools");
  const initLine = script.indexOf("init -input=false");
  assert.ok(preflightLine > 0 && preflightLine < installLine && preflightLine < initLine);
  const cases = [
    ["https://example.invalid/example-app.git", "0"],
    ["https://app.example-host.com/app.git", "1"],
  ];
  for (const [url, gitExit] of cases) {
    const { dir, file } = deployConfig(url);
    try {
      const rig = preflightEnv(dir, gitExit);
      const result = await runScript([join(here, "trio-deploy.sh"), "deploy", "--config", file], rig.env);
      assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
      const lines = result.stderr
        .trim()
        .split("\n")
        .filter((line) => line !== "");
      assert.equal(lines.length, 1);
      assert.match(lines[0], /^Fix: set git\.url in trio\.config\.yaml /);
      assert.equal(lines[0].includes("\n"), false);
      assert.equal(lines[0].includes("credential-planted-value"), false);
      const output = `${result.stdout}${result.stderr}`;
      assert.equal(output.includes("Applying"), false);
      assert.equal(output.includes("Outputs:"), false);
      assert.equal(existsSync(rig.tofuLog), false);
      if (gitExit === "0") assert.equal(existsSync(rig.gitLog), false);
      else assert.match(readFileSync(rig.gitLog, "utf8"), /ls-remote/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("deploy prints OpenTofu outputs once and the smoke command", async () => {
  const { dir, file } = deployConfig("https://app.example-host.com/app.git");
  try {
    const rig = preflightEnv(dir, "0");
    const result = await runScript([join(here, "trio-deploy.sh"), "deploy", "--config", file], rig.env);
    const output = `${result.stdout}${result.stderr}`;
    assert.equal(result.status, 0, output);
    assert.equal(output.includes("credential-planted-value"), false);
    const blocks = result.stdout.split("\n").filter((line) => line.trim() === "Outputs:");
    assert.equal(blocks.length, 1);
    assert.match(result.stdout, /^Then run: pnpm exec trio deploy smoke$/m);
    assert.equal(result.stdout.includes("trio-deploy.sh"), false);
    const calls = readFileSync(rig.tofuLog, "utf8")
      .split("\n")
      .filter((line) => line !== "");
    assert.ok(calls.some((line) => line.startsWith("apply ")), calls.join("\n"));
    assert.equal(calls.some((line) => line.startsWith("output")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

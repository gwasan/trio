import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { opencodeChildEnv, opencodeNeedsRoleCredentials, runOpencode } from "../src/opencode-driver.ts";

const ACCESS = "ASIAMOCKACCESSKEY01";
const SECRET = "mockSecretAccessKeyValue0123456789abcdef";
const SESSION = "mockSessionTokenValue0123456789";
const ROLE = "acme-instance-role";

type Seen = { method: string; url: string; token: string; ttl: string };

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no address");
  return "http://127.0.0.1:" + address.port;
}

async function mockImds(): Promise<{ base: string; seen: Seen[]; close: () => Promise<void> }> {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    const url = request.url ?? "";
    seen.push({
      method: request.method ?? "",
      url,
      token: String(request.headers["x-aws-ec2-metadata-token"] ?? ""),
      ttl: String(request.headers["x-aws-ec2-metadata-token-ttl-seconds"] ?? ""),
    });
    if (request.method === "PUT" && url === "/latest/api/token") {
      response.writeHead(200).end("mock-imds-token");
      return;
    }
    if (request.headers["x-aws-ec2-metadata-token"] !== "mock-imds-token") {
      response.writeHead(401).end();
      return;
    }
    if (url === "/latest/meta-data/iam/security-credentials/") {
      response.writeHead(200).end(ROLE + "\n");
      return;
    }
    if (url === "/latest/meta-data/iam/security-credentials/" + ROLE) {
      response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ Code: "Success", AccessKeyId: ACCESS, SecretAccessKey: SECRET, Token: SESSION }),
      );
      return;
    }
    response.writeHead(404).end();
  });
  const base = await listen(server);
  return { base, seen, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

async function mockContainer(): Promise<{ url: string; hits: () => number; close: () => Promise<void> }> {
  let hits = 0;
  const server = createServer((request, response) => {
    hits += 1;
    if (request.url === "/v2/credentials/task") {
      response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ AccessKeyId: ACCESS, SecretAccessKey: SECRET, Token: SESSION }),
      );
      return;
    }
    response.writeHead(404).end();
  });
  const base = await listen(server);
  return { url: base, hits: () => hits, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

function fakeOpencode(root: string): string {
  const bin = join(root, "fake-opencode.mjs");
  writeFileSync(
    bin,
    [
      "#!/usr/bin/env node",
      'import { readFileSync, writeFileSync } from "node:fs";',
      "const record = {",
      '  access: process.env.AWS_ACCESS_KEY_ID ?? "",',
      '  secret: process.env.AWS_SECRET_ACCESS_KEY ?? "",',
      '  session: process.env.AWS_SESSION_TOKEN ?? "",',
      '  config: readFileSync(process.env.OPENCODE_CONFIG ?? "", "utf8"),',
      "};",
      'writeFileSync(process.env.RECORD_PATH, JSON.stringify(record));',
      'process.stdout.write("fake opencode finished\\n");',
      "",
    ].join("\n"),
  );
  chmodSync(bin, 0o755);
  return bin;
}

type Recorded = { access: string; secret: string; session: string; config: string };

async function runFake(root: string, env: NodeJS.ProcessEnv): Promise<{ recorded: Recorded; output: string }> {
  const recordPath = join(root, "record-" + Math.random().toString(16).slice(2) + ".json");
  const result = await runOpencode({
    binary: fakeOpencode(root),
    worktree: root,
    prompt: "build",
    continuation: false,
    timeoutMs: 20_000,
    env: { ...env, RECORD_PATH: recordPath, PATH: process.env.PATH ?? "" },
  });
  assert.equal(result.ok, true, result.output);
  return { recorded: JSON.parse(readFileSync(recordPath, "utf8")) as Recorded, output: result.output };
}

function assertNoSecrets(text: string): void {
  assert.equal(text.includes(ACCESS), false);
  assert.equal(text.includes(SECRET), false);
  assert.equal(text.includes(SESSION), false);
}

test("#275 spawned OpenCode receives EC2 IMDSv2 role credentials only in its environment", async () => {
  const root = mkdtempSync(join(tmpdir(), "trio-275-imds-"));
  const imds = await mockImds();
  try {
    const { recorded, output } = await runFake(root, {
      TRIO_PROVIDER: "bedrock",
      TRIO_MODEL: "qwen.example-v1:0",
      AWS_REGION: "ap-southeast-2",
      TRIO_AWS_IMDS_BASE_URL: imds.base,
    });
    assert.equal(recorded.access, ACCESS);
    assert.equal(recorded.secret, SECRET);
    assert.equal(recorded.session, SESSION);
    assert.deepEqual(
      imds.seen.map((item) => item.method + " " + item.url),
      [
        "PUT /latest/api/token",
        "GET /latest/meta-data/iam/security-credentials/",
        "GET /latest/meta-data/iam/security-credentials/" + ROLE,
      ],
    );
    assert.equal(imds.seen[0]?.ttl, "21600");
    assert.equal(imds.seen[1]?.token, "mock-imds-token");
    assert.equal(imds.seen[2]?.token, "mock-imds-token");
    assertNoSecrets(recorded.config);
    assertNoSecrets(output);
    assert.equal(readdirSync(root).some((name) => name.startsWith("trio-opencode-")), false);
  } finally {
    await imds.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("#275 spawned OpenCode receives ECS container role credentials before IMDSv2", async () => {
  const root = mkdtempSync(join(tmpdir(), "trio-275-ecs-"));
  const ecs = await mockContainer();
  const imds = await mockImds();
  try {
    const relative = await runFake(root, {
      TRIO_PROVIDER: "bedrock",
      AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/task",
      TRIO_AWS_CONTAINER_CREDENTIALS_BASE_URL: ecs.url,
      TRIO_AWS_IMDS_BASE_URL: imds.base,
    });
    assert.equal(relative.recorded.access, ACCESS);
    assert.equal(relative.recorded.secret, SECRET);
    assert.equal(relative.recorded.session, SESSION);
    assert.equal(imds.seen.length, 0);
    assertNoSecrets(relative.recorded.config);
    const full = await runFake(root, {
      TRIO_PROVIDER: "bedrock",
      AWS_CONTAINER_CREDENTIALS_FULL_URI: ecs.url + "/v2/credentials/task",
      TRIO_AWS_IMDS_BASE_URL: imds.base,
    });
    assert.equal(full.recorded.access, ACCESS);
    assert.equal(full.recorded.session, SESSION);
    assert.equal(ecs.hits(), 2);
    assert.equal(imds.seen.length, 0);
  } finally {
    await ecs.close();
    await imds.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("#275 explicit static keys, a Bedrock bearer token, or a named profile skip the metadata service", async () => {
  const imds = await mockImds();
  try {
    const staticEnv = await opencodeChildEnv({
      TRIO_PROVIDER: "bedrock",
      AWS_ACCESS_KEY_ID: "explicit-access",
      AWS_SECRET_ACCESS_KEY: "explicit-secret",
      TRIO_AWS_IMDS_BASE_URL: imds.base,
    });
    assert.equal(staticEnv.AWS_ACCESS_KEY_ID, "explicit-access");
    assert.equal(staticEnv.AWS_SESSION_TOKEN, undefined);
    const bearer = await opencodeChildEnv({
      TRIO_PROVIDER: "bedrock",
      AWS_BEARER_TOKEN_BEDROCK: "bearer-value",
      TRIO_AWS_IMDS_BASE_URL: imds.base,
    });
    assert.equal(bearer.AWS_ACCESS_KEY_ID, undefined);
    const profile = await opencodeChildEnv({
      TRIO_PROVIDER: "bedrock",
      AWS_PROFILE: "acme",
      TRIO_AWS_IMDS_BASE_URL: imds.base,
    });
    assert.equal(profile.AWS_ACCESS_KEY_ID, undefined);
    const gateway = await opencodeChildEnv({
      TRIO_PROVIDER: "openai-compatible",
      TRIO_AWS_IMDS_BASE_URL: imds.base,
    });
    assert.equal(gateway.AWS_ACCESS_KEY_ID, undefined);
    assert.equal(imds.seen.length, 0);
    assert.equal(opencodeNeedsRoleCredentials({ TRIO_PROVIDER: "bedrock" }), true);
    assert.equal(opencodeNeedsRoleCredentials({ TRIO_PROVIDER: "litellm" }), false);
  } finally {
    await imds.close();
  }
});

test("#275 unreachable metadata leaves the OpenCode environment unchanged and leaks nothing", async () => {
  const root = mkdtempSync(join(tmpdir(), "trio-275-none-"));
  try {
    const { recorded, output } = await runFake(root, {
      TRIO_PROVIDER: "bedrock",
      TRIO_AWS_IMDS_BASE_URL: "http://127.0.0.1:9",
    });
    assert.equal(recorded.access, "");
    assert.equal(recorded.secret, "");
    assert.equal(recorded.session, "");
    assert.equal(existsSync(join(root, "opencode.json")), false);
    assertNoSecrets(output);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

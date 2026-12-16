import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { healthBody, start } from "../runtime/serve.mjs";
import { readLadder, resolveProvider } from "../runtime/providers.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const base = readFileSync(join(root, "config/base.yaml"), "utf8");
const ladder = readLadder(base, "chief-of-staff");

test("the runtime image command is the current process entry", () => {
  const dockerfile = readFileSync(join(root, "deploy/runtime/Dockerfile"), "utf8");
  assert.match(dockerfile, /CMD \["node", "\/srv\/serve\.mjs"\]/);
  assert.match(dockerfile, /TRIO_RUNTIME_IMAGE/);
});

test("the platform schema accepts a kubernetes environment", () => {
  const schema = JSON.parse(readFileSync(join(root, "config/schema/base.schema.json"), "utf8"));
  assert.ok(schema.properties.environment.enum.includes("kubernetes"));
  assert.ok(schema.properties.environment.enum.includes("free-box"));
});

test("fake reads the first ladder rung and the config environment", () => {
  for (const role of ["chief-of-staff", "engineer", "tester"]) {
    const settings = resolveProvider({ TRIO_ROLE: role, TRIO_PROVIDER: "fake" }, base);
    assert.equal(settings.id, "fake");
    assert.equal(settings.role, role);
    assert.equal(settings.model, ladder.model);
    assert.equal(settings.model, "openai.gpt-oss-20b-1:0");
    assert.equal(settings.environment, "free-box");
    assert.equal(settings.region, "ap-southeast-2");
  }
});

test("an unset provider uses the config ladder, and the region is not fixed in code", () => {
  const settings = resolveProvider({ TRIO_ROLE: "chief-of-staff" }, base);
  assert.equal(settings.id, "bedrock");
  assert.equal(settings.region, "ap-southeast-2");
  const moved = base.replace("region: ap-southeast-2", "region: eu-west-1");
  assert.equal(resolveProvider({ TRIO_ROLE: "engineer" }, moved).region, "eu-west-1");
  assert.equal(
    resolveProvider({ TRIO_ROLE: "engineer", AWS_REGION: "us-east-1" }, moved).region,
    "us-east-1",
  );
});

test("kubernetes is a legal environment value", () => {
  const settings = resolveProvider(
    { TRIO_ROLE: "tester", TRIO_PROVIDER: "fake", TRIO_ENVIRONMENT: "kubernetes", TRIO_TEAM: "payments" },
    base,
  );
  assert.equal(settings.environment, "kubernetes");
  assert.equal(settings.team, "payments");
  assert.throws(
    () => resolveProvider({ TRIO_ROLE: "tester", TRIO_PROVIDER: "fake", TRIO_ENVIRONMENT: "laptop" }, base),
    /Fix:/,
  );
});

test("openai-compatible, litellm, and portkey keep the model id and take the key from the environment", () => {
  const cases = [
    { id: "openai-compatible", baseUrl: "http://127.0.0.1:8088/v1", model: "org/model-id" },
    { id: "litellm", baseUrl: "http://127.0.0.1:4000", model: "openai.gpt-oss-20b-1:0" },
    { id: "portkey", baseUrl: "http://127.0.0.1:8787", model: "openai/gpt-oss-20b" },
  ];
  for (const item of cases) {
    const settings = resolveProvider(
      {
        TRIO_ROLE: "chief-of-staff",
        TRIO_PROVIDER: item.id,
        TRIO_MODEL: item.model,
        TRIO_BASE_URL: item.baseUrl,
        TRIO_PROVIDER_PATH: "/v1/chat/completions",
        TRIO_API_KEY_ENV: "TRIO_TEST_KEY",
        TRIO_TEST_KEY: "present",
        TRIO_PROVIDER_HEADERS: JSON.stringify({ "x-portkey-api-key": "present" }),
      },
      "",
    );
    assert.equal(settings.id, item.id);
    assert.equal(settings.model, item.model);
    assert.equal(settings.baseUrl, item.baseUrl);
    assert.equal(settings.path, "/v1/chat/completions");
    assert.equal(settings.apiKeyEnv, "TRIO_TEST_KEY");
    assert.equal(JSON.stringify(healthBody(settings)).includes("present"), false);
    assert.equal(JSON.stringify(healthBody(settings)).includes("127.0.0.1"), false);
  }
});

test("a shaped provider fails closed without a key or a credential-free base url", () => {
  assert.throws(
    () =>
      resolveProvider(
        { TRIO_ROLE: "engineer", TRIO_PROVIDER: "litellm", TRIO_MODEL: "m", TRIO_BASE_URL: "http://127.0.0.1:4000" },
        "",
      ),
    /Fix:/,
  );
  assert.throws(
    () =>
      resolveProvider(
        {
          TRIO_ROLE: "engineer",
          TRIO_PROVIDER: "portkey",
          TRIO_MODEL: "m",
          TRIO_BASE_URL: "http://user:secret@127.0.0.1:8787",
          TRIO_API_KEY: "present",
        },
        "",
      ),
    /Fix:/,
  );
  assert.throws(
    () => resolveProvider({ TRIO_ROLE: "tester", TRIO_PROVIDER: "fake" }, `sk-${"a".repeat(20)}`),
    /Fix:/,
  );
});

test("the health endpoint reports the loaded provider and hides credentials", async () => {
  const settings = resolveProvider(
    { TRIO_ROLE: "chief-of-staff", TRIO_PROVIDER: "fake", TRIO_TEAM: "payments" },
    base,
  );
  const server = start(0, settings);
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      status: "ok",
      role: "chief-of-staff",
      provider: "fake",
      model: ladder.model,
      environment: "free-box",
      team: "payments",
    });
    const missing = await fetch(`http://127.0.0.1:${address.port}/chat`);
    assert.equal(missing.status, 404);
  } finally {
    server.close();
  }
});

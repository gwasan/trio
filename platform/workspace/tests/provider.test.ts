import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { completeOrFallback, createWorkspaceProvider } from "../src/provider.ts";

const keys = [
  "TRIO_PROVIDER",
  "TRIO_MODEL",
  "TRIO_MODELS",
  "TRIO_BASE_URL",
  "TRIO_API_KEY",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
] as const;

function withEnv(values: Record<string, string | undefined>, body: () => void): void {
  const previous: Record<string, string | undefined> = {};
  for (const key of keys) previous[key] = process.env[key];
  try {
    for (const key of keys) delete process.env[key];
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    body();
  } finally {
    for (const key of keys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("Bedrock turns on from TRIO_PROVIDER without static AWS keys", () => {
  withEnv(
    {
      TRIO_PROVIDER: "bedrock",
      TRIO_MODEL: "openai.gpt-oss-20b-1:0",
      AWS_REGION: "ap-southeast-2",
    },
    () => {
      const provider = createWorkspaceProvider();
      assert.equal(provider?.id, "bedrock");
      assert.equal(provider?.modelId, "openai.gpt-oss-20b-1:0");
    },
  );
});

test("Bedrock turns on from AWS_REGION and the configured model list", () => {
  withEnv(
    {
      AWS_REGION: "ap-southeast-2",
      TRIO_MODELS: "openai.gpt-oss-20b-1:0,amazon.nova-lite-v1:0",
    },
    () => {
      const provider = createWorkspaceProvider();
      assert.equal(provider?.id, "bedrock");
      assert.equal(provider?.modelId, "openai.gpt-oss-20b-1:0");
    },
  );
});

test("Bedrock stays off when the model or region is missing", () => {
  withEnv({ TRIO_PROVIDER: "bedrock", AWS_REGION: "ap-southeast-2" }, () => {
    assert.equal(createWorkspaceProvider(), undefined);
  });
});

test("the workspace provider falls back to the next configured model after a throttle", async () => {
  const calls: string[] = [];
  await withEnvAsync(
    {
      TRIO_PROVIDER: "bedrock",
      AWS_REGION: "ap-southeast-2",
      AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
      AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      TRIO_MODELS: "openai.gpt-oss-20b-1:0,amazon.nova-lite-v1:0",
    },
    async () => {
      const original = globalThis.fetch;
      globalThis.fetch = (async (input) => {
        const url = decodeURIComponent(String(input));
        calls.push(url);
        if (url.includes("openai.gpt-oss-20b-1:0")) {
          return { ok: false, status: 429, text: async () => JSON.stringify({ message: "Throttled" }) } as Response;
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ output: { message: { content: [{ text: "Hello from the fallback model." }] } } }),
        } as Response;
      }) as typeof fetch;
      try {
        const provider = createWorkspaceProvider();
        assert.equal(provider?.modelId, "openai.gpt-oss-20b-1:0");
        const reply = await completeOrFallback(provider, "Say hello", "fallback");
        assert.equal(reply, "Hello from the fallback model.");
        assert.equal(calls.some((url) => url.includes("openai.gpt-oss-20b-1:0")), true);
        assert.equal(calls.some((url) => url.includes("amazon.nova-lite-v1:0")), true);
      } finally {
        globalThis.fetch = original;
      }
    },
  );
});

test("the workspace provider calls the policy-selected model after it was created", async () => {
  const costDir = mkdtempSync(join(tmpdir(), "trio-provider-policy-"));
  const database = join(costDir, "usage.db");
  const db = new DatabaseSync(database);
  db.exec("create table part (data text)");
  db.prepare("insert into part(data) values (?)").run(JSON.stringify({ type: "step-finish", tokens: { input: 2_200_000, output: 150_000 } }));
  db.close();
  writeFileSync(join(costDir, "budget.json"), JSON.stringify({
    attemptCapUsd: 4,
    totalCapUsd: 42,
    previousSpendUsd: 0,
    inputPerMillion: 1.68,
    outputPerMillion: 5.28,
    database,
    baselineRow: 0,
  }) + "\n");
  const calls: string[] = [];
  const previousCost = process.env.TRIO_COST_CONTROL_DIR;
  await withEnvAsync(
    {
      TRIO_PROVIDER: "bedrock",
      TRIO_MODEL: "global.zai.glm-5.3",
      AWS_REGION: "ap-southeast-2",
      AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
      AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
    },
    async () => {
      const original = globalThis.fetch;
      globalThis.fetch = (async (input) => {
        calls.push(decodeURIComponent(String(input)));
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ output: { message: { content: [{ text: "policy model" }] } } }),
        } as Response;
      }) as typeof fetch;
      try {
        delete process.env.TRIO_COST_CONTROL_DIR;
        const provider = createWorkspaceProvider();
        assert.equal(provider?.modelId, "global.zai.glm-5.3");
        process.env.TRIO_COST_CONTROL_DIR = costDir;
        assert.equal(provider?.modelId, "global.moonshotai.kimi-k3");
        const reply = await provider?.complete({ message: "Say hello" });
        assert.equal(reply, "policy model");
        assert.equal(calls.some((url) => url.includes("global.moonshotai.kimi-k3")), true);
        assert.equal(calls.some((url) => url.includes("global.zai.glm-5.3")), false);
      } finally {
        globalThis.fetch = original;
        if (previousCost === undefined) delete process.env.TRIO_COST_CONTROL_DIR;
        else process.env.TRIO_COST_CONTROL_DIR = previousCost;
      }
    },
  );
  rmSync(costDir, { recursive: true, force: true });
});

async function withEnvAsync(values: Record<string, string | undefined>, body: () => Promise<void>): Promise<void> {
  const previous: Record<string, string | undefined> = {};
  for (const key of keys) previous[key] = process.env[key];
  try {
    for (const key of keys) delete process.env[key];
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await body();
  } finally {
    for (const key of keys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

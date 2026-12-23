import assert from "node:assert/strict";
import { test } from "node:test";

import { createWorkspaceProvider } from "../src/provider.ts";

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

import assert from "node:assert/strict";
import { test } from "node:test";

import { createModelProvider } from "../src/index.ts";

const credentials = {
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
  sessionToken: "SESSIONTOKENEXAMPLE",
};

function okResponse(): Response {
  return {
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        output: { message: { content: [{ text: "Hello from the alerts team." }] } },
        stopReason: "end_turn",
      }),
  } as Response;
}

function tokenBodies(bodies: string[]): number[] {
  return bodies.map((body) => {
    const parsed = JSON.parse(body) as { inferenceConfig?: { maxTokens?: number } };
    return parsed.inferenceConfig?.maxTokens ?? 0;
  });
}

test("issue 250: Bedrock caps maxTokens for openai.gpt-oss-20b-1:0", async () => {
  const bodies: string[] = [];
  const provider = createModelProvider({
    provider: "bedrock",
    settings: {
      region: "ap-southeast-2",
      modelId: "openai.gpt-oss-20b-1:0",
      credentials,
      now: new Date("2026-12-27T00:00:00.000Z"),
      fetchImpl: (async (_url, init) => {
        bodies.push(String(init?.body ?? ""));
        return okResponse();
      }) as typeof fetch,
    },
  });
  const reply = await provider.complete({ message: "Write the alerts page.", maxTokens: 16384 });
  assert.equal(reply, "Hello from the alerts team.");
  assert.deepEqual(tokenBodies(bodies), [9500]);
});

test("issue 250: Bedrock caps maxTokens for amazon.nova-lite-v1:0", async () => {
  const bodies: string[] = [];
  const provider = createModelProvider({
    provider: "bedrock",
    settings: {
      region: "ap-southeast-2",
      modelId: "amazon.nova-lite-v1:0",
      credentials,
      now: new Date("2026-12-27T00:00:00.000Z"),
      fetchImpl: (async (_url, init) => {
        bodies.push(String(init?.body ?? ""));
        return okResponse();
      }) as typeof fetch,
    },
  });
  await provider.complete({ message: "Write the alerts page.", maxTokens: 16384 });
  assert.deepEqual(tokenBodies(bodies), [5000]);
});

test("issue 250: Bedrock leaves a higher-ceiling model at the requested maxTokens", async () => {
  const bodies: string[] = [];
  const provider = createModelProvider({
    provider: "bedrock",
    settings: {
      region: "ap-southeast-2",
      modelId: "anthropic.claude-sonnet-4-20250514-v1:0",
      credentials,
      now: new Date("2026-12-27T00:00:00.000Z"),
      fetchImpl: (async (_url, init) => {
        bodies.push(String(init?.body ?? ""));
        return okResponse();
      }) as typeof fetch,
    },
  });
  await provider.complete({ message: "Write the alerts page.", maxTokens: 16384 });
  assert.deepEqual(tokenBodies(bodies), [16384]);
});

test("issue 250: Bedrock retries once when a ValidationException names a lower token ceiling", async () => {
  const bodies: string[] = [];
  const provider = createModelProvider({
    provider: "bedrock",
    settings: {
      region: "ap-southeast-2",
      modelId: "example.unknown-model-v1:0",
      credentials,
      now: new Date("2026-12-27T00:00:00.000Z"),
      fetchImpl: (async (_url, init) => {
        bodies.push(String(init?.body ?? ""));
        if (bodies.length === 1) {
          return {
            ok: false,
            status: 400,
            text: async () =>
              JSON.stringify({
                message:
                  "The maximum tokens you requested exceeds the model limit of 10000. Try again with a maximum tokens value that is lower than 10000.",
              }),
          } as Response;
        }
        return okResponse();
      }) as typeof fetch,
    },
  });
  const reply = await provider.complete({ message: "Write the alerts page.", maxTokens: 16384 });
  assert.equal(reply, "Hello from the alerts team.");
  assert.deepEqual(tokenBodies(bodies), [16384, 10000]);
});

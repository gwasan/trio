import assert from "node:assert/strict";
import { test } from "node:test";

import { createModelProvider, visibleReplyText } from "../src/index.ts";

const credentials = {
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
  sessionToken: "SESSIONTOKENEXAMPLE",
};

test("the Bedrock provider returns text from a custom message and a reasoning-plus-text payload", async () => {
  let sent = "";
  const provider = createModelProvider({
    provider: "bedrock",
    settings: {
      region: "ap-southeast-2",
      modelId: "openai.gpt-oss-20b-1:0",
      credentials,
      now: new Date("2026-12-17T00:00:00.000Z"),
      fetchImpl: (async (_url, init) => {
        sent = String(init?.body ?? "");
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              output: {
                message: {
                  content: [
                    { reasoningContent: { reasoningText: { text: "Plan a short greeting." } } },
                    { text: "Hello from the payments team." },
                  ],
                },
              },
              stopReason: "end_turn",
            }),
        } as Response;
      }) as typeof fetch,
    },
  });
  const reply = await provider.complete({ message: "Say hello from the payments team." });
  assert.equal(reply, "Hello from the payments team.");
  assert.match(sent, /Say hello from the payments team/);
  assert.equal(provider.modelId, "openai.gpt-oss-20b-1:0");
});

test("the OpenAI-compatible provider posts to the configured gateway", async () => {
  let url = "";
  let auth = "";
  const provider = createModelProvider({
    provider: "openai-compatible",
    settings: {
      baseUrl: "https://gateway.example/v1",
      modelId: "team-model",
      apiKey: "gateway-key",
      fetchImpl: (async (input, init) => {
        url = String(input);
        auth = String((init?.headers as Record<string, string> | undefined)?.authorization ?? "");
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ choices: [{ message: { content: "Hello from the gateway." } }] }),
        } as Response;
      }) as typeof fetch,
    },
  });
  const reply = await provider.complete({ message: "Say hello from the payments team." });
  assert.equal(reply, "Hello from the gateway.");
  assert.equal(url, "https://gateway.example/v1/chat/completions");
  assert.equal(auth, "Bearer gateway-key");
});

test("the Bedrock provider reads instance-role credentials when static keys are absent", async () => {
  const previous = {
    AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
    AWS_SESSION_TOKEN: process.env.AWS_SESSION_TOKEN,
    AWS_PROFILE: process.env.AWS_PROFILE,
    AWS_SHARED_CREDENTIALS_FILE: process.env.AWS_SHARED_CREDENTIALS_FILE,
  };
  delete process.env.AWS_ACCESS_KEY_ID;
  delete process.env.AWS_SECRET_ACCESS_KEY;
  delete process.env.AWS_SESSION_TOKEN;
  delete process.env.AWS_PROFILE;
  process.env.AWS_SHARED_CREDENTIALS_FILE = "/tmp/trio-missing-aws-credentials";
  try {
    let signed = "";
    const provider = createModelProvider({
      provider: "bedrock",
      settings: {
        region: "ap-southeast-2",
        modelId: "openai.gpt-oss-20b-1:0",
        now: new Date("2026-12-17T00:00:00.000Z"),
        fetchImpl: (async (input, init) => {
          const url = String(input);
          if (url.endsWith("/latest/api/token")) {
            return { ok: true, status: 200, text: async () => "imds-token" } as Response;
          }
          if (url.endsWith("/iam/security-credentials/")) {
            return { ok: true, status: 200, text: async () => "trio-instance" } as Response;
          }
          if (url.endsWith("/iam/security-credentials/trio-instance")) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                Code: "Success",
                AccessKeyId: "ASIAEXAMPLE",
                SecretAccessKey: "secret",
                Token: "session",
              }),
            } as Response;
          }
          signed = String((init?.headers as Record<string, string> | undefined)?.authorization ?? "");
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                output: { message: { content: [{ text: "Hello from the instance role." }] } },
              }),
          } as Response;
        }) as typeof fetch,
      },
    });
    const reply = await provider.complete({ message: "Say hello from the instance role." });
    assert.equal(reply, "Hello from the instance role.");
    assert.match(signed, /Credential=ASIAEXAMPLE\//);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("instance-role credential lookup sends an abort signal so a missing metadata service cannot stall", async () => {
  const previous = {
    AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
    AWS_SESSION_TOKEN: process.env.AWS_SESSION_TOKEN,
    AWS_PROFILE: process.env.AWS_PROFILE,
    AWS_SHARED_CREDENTIALS_FILE: process.env.AWS_SHARED_CREDENTIALS_FILE,
  };
  delete process.env.AWS_ACCESS_KEY_ID;
  delete process.env.AWS_SECRET_ACCESS_KEY;
  delete process.env.AWS_SESSION_TOKEN;
  delete process.env.AWS_PROFILE;
  process.env.AWS_SHARED_CREDENTIALS_FILE = "/tmp/trio-missing-aws-credentials";
  try {
    let sawSignal = false;
    const started = Date.now();
    const provider = createModelProvider({
      provider: "bedrock",
      settings: {
        region: "ap-southeast-2",
        modelId: "openai.gpt-oss-20b-1:0",
        fetchImpl: (async (_input, init) => {
          sawSignal = init?.signal instanceof AbortSignal;
          await new Promise((_, reject) => {
            const timer = setTimeout(() => reject(new Error("metadata hung")), 10_000);
            init?.signal?.addEventListener("abort", () => {
              clearTimeout(timer);
              reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
            });
          });
          return { ok: false, status: 500, text: async () => "" } as Response;
        }) as typeof fetch,
      },
    });
    await assert.rejects(() => provider.complete({ message: "Say hello." }));
    assert.equal(sawSignal, true);
    assert.equal(Date.now() - started < 4000, true);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("visibleReplyText ignores a reasoning-only block", () => {
  assert.equal(
    visibleReplyText({
      output: { message: { content: [{ reasoningContent: { reasoningText: { text: "thinking" } } }] } },
    }),
    "",
  );
});

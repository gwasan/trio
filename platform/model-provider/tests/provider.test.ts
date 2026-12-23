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

test("visibleReplyText ignores a reasoning-only block", () => {
  assert.equal(
    visibleReplyText({
      output: { message: { content: [{ reasoningContent: { reasoningText: { text: "thinking" } } }] } },
    }),
    "",
  );
});

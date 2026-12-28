import assert from "node:assert/strict";
import { test } from "node:test";

import { createModelProvider } from "../src/index.ts";

const credentials = {
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
};

test("#274 Bedrock provider rewrites malformed toolUse.name values", async () => {
  const bad = ["read file", "read.file", "tools:read", "", "read/file"];
  let sent = "";
  const provider = createModelProvider({
    provider: "bedrock",
    settings: {
      region: "ap-southeast-2",
      modelId: "example.model-v1:0",
      credentials,
      now: new Date("2026-12-17T00:00:00.000Z"),
      fetchImpl: (async (_url, init) => {
        sent = String(init?.body ?? "");
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              output: { message: { content: [{ text: "done" }] } },
              stopReason: "end_turn",
            }),
        } as Response;
      }) as typeof fetch,
    },
  });
  assert.equal(typeof provider.converseTools, "function");
  await provider.converseTools!({
    messages: [
      { role: "user", text: "Build the page." },
      {
        role: "assistant",
        toolCalls: bad.map((name, index) => ({ id: `call-${index + 1}`, name, input: {} })),
      },
      {
        role: "user",
        toolResults: bad.map((_name, index) => ({
          toolCallId: `call-${index + 1}`,
          content: "Fix: invalid tool name.",
          isError: true,
        })),
      },
    ],
  });
  const body = JSON.parse(sent) as {
    messages: { content: { toolUse?: { name: string } }[] }[];
  };
  const names = body.messages[1]?.content.map((part) => part.toolUse?.name);
  assert.deepEqual(names, bad.map(() => "invalid_tool"));
});

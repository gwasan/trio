import assert from "node:assert/strict";
import { test } from "node:test";

import { createModelProvider } from "../src/index.ts";

const credentials = {
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
};

test("Bedrock Converse maps multi-turn tool calls and tool results", async () => {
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
              output: {
                message: {
                  content: [
                    { text: "Reading the file." },
                    { toolUse: { toolUseId: "call-2", name: "read_file", input: { path: "app/page.tsx" } } },
                  ],
                },
              },
              stopReason: "tool_use",
            }),
        } as Response;
      }) as typeof fetch,
    },
  });
  assert.equal(typeof provider.converseTools, "function");
  const reply = await provider.converseTools!({
    system: "Stay inside the worktree.",
    messages: [
      { role: "user", text: "Update the page." },
      {
        role: "assistant",
        text: "Listing files.",
        toolCalls: [{ id: "call-1", name: "list_files", input: {} }],
      },
      { role: "user", toolResults: [{ toolCallId: "call-1", content: "app/page.tsx" }] },
    ],
    tools: [
      {
        name: "read_file",
        description: "Read a file.",
        parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
    ],
    maxTokens: 1024,
  });
  const body = JSON.parse(sent) as {
    system: { text: string }[];
    messages: { role: string; content: Record<string, unknown>[] }[];
    toolConfig: { tools: { toolSpec: { name: string; inputSchema: { json: unknown } } }[] };
  };
  assert.equal(body.system[0]?.text, "Stay inside the worktree.");
  assert.equal(body.messages.length, 3);
  assert.deepEqual(body.messages[1]?.content[1], {
    toolUse: { toolUseId: "call-1", name: "list_files", input: {} },
  });
  assert.deepEqual(body.messages[2]?.content[0], {
    toolResult: { toolUseId: "call-1", content: [{ text: "app/page.tsx" }] },
  });
  assert.equal(body.toolConfig.tools[0]?.toolSpec.name, "read_file");
  assert.equal(reply.text, "Reading the file.");
  assert.equal(reply.stopReason, "tool_use");
  assert.deepEqual(reply.toolCalls, [{ id: "call-2", name: "read_file", input: { path: "app/page.tsx" } }]);
  const plain = await provider.complete({ message: "Say hello." });
  assert.equal(plain, "Reading the file.");
});

test("OpenAI-compatible tool calling maps messages, tools, and tool_calls", async () => {
  let sent = "";
  const provider = createModelProvider({
    provider: "openai-compatible",
    settings: {
      baseUrl: "https://gateway.example/v1",
      modelId: "team-model",
      apiKey: "gateway-key",
      fetchImpl: (async (_url, init) => {
        sent = String(init?.body ?? "");
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: "call-2",
                        type: "function",
                        function: { name: "write_file", arguments: JSON.stringify({ path: "a.txt", content: "hi" }) },
                      },
                    ],
                  },
                },
              ],
            }),
        } as Response;
      }) as typeof fetch,
    },
  });
  const reply = await provider.converseTools!({
    system: "Stay inside the worktree.",
    messages: [
      { role: "user", text: "Create a file." },
      { role: "assistant", toolCalls: [{ id: "call-1", name: "list_files", input: {} }] },
      { role: "user", toolResults: [{ toolCallId: "call-1", content: "README.md" }] },
    ],
    tools: [
      {
        name: "write_file",
        description: "Write a file.",
        parameters: { type: "object", properties: { path: { type: "string" } } },
      },
    ],
  });
  const body = JSON.parse(sent) as {
    messages: Record<string, unknown>[];
    tools: { type: string; function: { name: string } }[];
  };
  assert.deepEqual(body.messages[0], { role: "system", content: "Stay inside the worktree." });
  assert.deepEqual(body.messages[1], { role: "user", content: "Create a file." });
  assert.equal(body.messages[2]?.role, "assistant");
  assert.deepEqual(body.messages[3], { role: "tool", tool_call_id: "call-1", content: "README.md" });
  assert.equal(body.tools[0]?.function.name, "write_file");
  assert.equal(reply.text, "");
  assert.equal(reply.stopReason, "tool_calls");
  assert.deepEqual(reply.toolCalls, [{ id: "call-2", name: "write_file", input: { path: "a.txt", content: "hi" } }]);
});

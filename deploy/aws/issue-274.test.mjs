import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { bedrockToolUseName, converseTools } from "../../template/app/deploy/bedrock.mjs";
import { renderStack } from "../../template/app/deploy/app-stack.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

test("#274 portal image installs OpenCode and selects the opencode builder driver", () => {
  const text = readFileSync(join(root, "template/app/deploy/portal.Dockerfile"), "utf8");
  assert.match(text, /npm install -g opencode-ai@\d+\.\d+\.\d+/);
  assert.match(text, /^ENV TRIO_BUILDER_DRIVER=opencode$/m);
  assert.match(text, /dist\/platform\/portal\/src\/server\.js/);
});

test("#274 generated portal service sets the opencode builder driver", () => {
  const rendered = renderStack({
    appName: "sample",
    teams: ["alpha"],
    host: "example.com",
    region: "ap-southeast-2",
    modelId: "example.model-v1:0",
  });
  const start = rendered.compose.indexOf("\n  portal:\n");
  assert.notEqual(start, -1);
  const rest = rendered.compose.slice(start + 1);
  const next = rest.slice(1).search(/\n(?:  [a-z][a-z0-9-]*:|volumes:)/);
  const portal = next === -1 ? rest : rest.slice(0, next + 1);
  assert.match(portal, /TRIO_BUILDER_DRIVER: opencode/);
});

test("#274 Bedrock toolUse.name is sanitized before it is sent back", async () => {
  const bad = ["read file", "read.file", "tools:read", "", "read/file", "name with spaces"];
  for (const name of bad) assert.equal(bedrockToolUseName(name), "invalid_tool", JSON.stringify(name));
  assert.equal(bedrockToolUseName("read_file"), "read_file");
  assert.equal(bedrockToolUseName("read-file"), "read-file");

  let sent = "";
  const credentials = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret" };
  await converseTools({
    region: "ap-southeast-2",
    modelId: "example.model-v1:0",
    credentials,
    now: new Date("2026-12-17T00:00:00.000Z"),
    messages: [
      { role: "user", text: "Build the page." },
      {
        role: "assistant",
        toolCalls: bad.map((name, index) => ({ id: `call-${index + 1}`, name, input: {} })),
      },
      {
        role: "user",
        toolResults: bad.map((_name, index) => ({ toolCallId: `call-${index + 1}`, content: "Fix: invalid tool name.", isError: true })),
      },
    ],
    fetchImpl: async (_url, init) => {
      sent = String(init?.body ?? "");
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            output: { message: { content: [{ text: "done" }] } },
            stopReason: "end_turn",
          }),
      };
    },
  });
  const body = JSON.parse(sent);
  const names = body.messages[1].content.map((part) => part.toolUse.name);
  assert.deepEqual(names, bad.map(() => "invalid_tool"));
  for (const name of names) assert.match(name, /^[a-zA-Z0-9_-]+$/);
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createServer } from "node:net";
import { test } from "node:test";

import { setLogger, toA2a } from "@google/adk";
import { ClientFactory } from "@a2a-js/sdk/client";

import { createChiefAgent, type DraftBox } from "../src/chief/agent.js";
import { SqliteTeamMemory } from "../src/memory.js";
import { ModelAdapter } from "../src/model/adapter.js";
import { ScriptedBedrockClient, chiefDraftResponse } from "../src/model/fake-client.js";

setLogger(null);

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      server.close(() => resolve(address.port));
    });
    server.on("error", reject);
  });
}

test("the TypeScript ADK exposes the chief of staff over A2A", { timeout: 60_000 }, async () => {
  const bedrock = new ScriptedBedrockClient(chiefDraftResponse);
  const memory = new SqliteTeamMemory(":memory:");
  const drafts: DraftBox = { drafts: [] };
  const agent = createChiefAgent({
    team: "payments",
    adapter: new ModelAdapter(
      bedrock,
      {
        framework: "google-adk",
        modelLadder: [{ provider: "bedrock", name: "openai.gpt-oss-20b-1:0" }],
        stepUpAfterFailures: 1,
      },
      "ap-southeast-2",
    ),
    memory,
    drafts,
    sleep: async () => undefined,
  });
  const port = await freePort();
  const app = await toA2a(agent, {
    host: "127.0.0.1",
    port,
    protocol: "http",
    allowUnauthenticated: true,
  });
  const server: Server = await new Promise((resolve, reject) => {
    const listening = app.listen(port, "127.0.0.1", () => resolve(listening));
    listening.on("error", reject);
  });
  try {
    const client = await new ClientFactory().createFromUrl(`http://127.0.0.1:${port}`);
    const result = await client.sendMessage({
      message: {
        kind: "message",
        messageId: randomUUID(),
        role: "user",
        parts: [{ kind: "text", text: "Team: payments\n\nRefuse a refund over the paid amount" }],
      },
    });
    assert.equal(drafts.drafts.length, 1);
    assert.ok((drafts.drafts[0]?.checks.length ?? 0) >= 1);
    assert.ok(result);
    const call = bedrock.calls.find((entry) => entry.tools?.some((tool) => tool.name === "write_work_item"));
    assert.ok(call, "the A2A turn called Bedrock Converse with the write_work_item tool");
    assert.equal(call?.region, "ap-southeast-2");
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    memory.close();
  }
});

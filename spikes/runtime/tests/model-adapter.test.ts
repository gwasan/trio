import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { ConverseCommand, type ConverseCommandOutput } from "@aws-sdk/client-bedrock-runtime";

import type { AgentSettings } from "../src/config.js";
import { ModelAdapter, ModelCallError } from "../src/model/adapter.js";
import {
  AwsBedrockConverseClient,
  createBedrockClient,
  defaultCreateAwsSdk,
} from "../src/model/aws-client.js";
import { RecordedBedrockClient, ScriptedBedrockClient, loadRecordedResponse } from "../src/model/fake-client.js";
import type { ConverseRequest, ConverseResponse } from "../src/model/types.js";

const region = "ap-southeast-2";

function settings(names: string[], stepUpAfterFailures = 1): AgentSettings {
  return {
    framework: "test",
    modelLadder: names.map((name) => ({ provider: "bedrock", name })),
    stepUpAfterFailures,
  };
}

const ping = {
  messages: [{ role: "user" as const, content: [{ text: "ping" }] }],
  tools: [{ name: "write_work_item", description: "Write a spec", inputSchema: { type: "object" } }],
};

function ok(modelId: string): ConverseResponse {
  return {
    stopReason: "end_turn",
    output: { message: { role: "assistant", content: [{ text: modelId }] } },
  };
}

test("steps up a rung only after a failed check, and stays on a pass", async () => {
  const scripted = new ScriptedBedrockClient((request) => ok(request.modelId));
  const adapter = new ModelAdapter(scripted, settings(["cheap", "mid", "big"], 2), region);

  await adapter.converse(ping);
  assert.equal(scripted.calls[0]?.modelId, "cheap");
  assert.equal(scripted.calls[0]?.region, region);
  assert.equal(scripted.calls[0]?.tools?.[0]?.name, "write_work_item");

  adapter.noteCheckFailed();
  await adapter.converse(ping);
  assert.equal(scripted.calls[1]?.modelId, "cheap");

  adapter.noteCheckFailed();
  await adapter.converse(ping);
  assert.equal(scripted.calls[2]?.modelId, "mid");

  adapter.noteCheckPassed();
  await adapter.converse(ping);
  assert.equal(scripted.calls[3]?.modelId, "mid");

  adapter.noteCheckFailed();
  adapter.noteCheckFailed();
  adapter.noteCheckFailed();
  await adapter.converse(ping);
  assert.equal(scripted.calls[4]?.modelId, "big");
});

test("a pass leaves the rung where it is when one failure changes the model", async () => {
  const scripted = new ScriptedBedrockClient((request) => ok(request.modelId));
  const adapter = new ModelAdapter(scripted, settings(["cheap", "mid", "big"], 1), region);

  await adapter.converse(ping);
  adapter.noteCheckPassed();
  await adapter.converse(ping);
  assert.equal(scripted.calls[1]?.modelId, "cheap");

  adapter.noteCheckFailed();
  await adapter.converse(ping);
  assert.equal(scripted.calls[2]?.modelId, "mid");

  adapter.noteCheckPassed();
  await adapter.converse(ping);
  assert.equal(scripted.calls[3]?.modelId, "mid");
  assert.equal(adapter.currentModelId(), "mid");
});

test("a failed model call retries with growing waits and does not change the rung", async () => {
  let attempts = 0;
  const scripted = new ScriptedBedrockClient((request) => {
    attempts += 1;
    if (attempts < 3) throw new Error(`down ${request.modelId}`);
    return ok(request.modelId);
  });
  const adapter = new ModelAdapter(scripted, settings(["cheap", "big"]), region);
  const sleeps: number[] = [];
  const response = await adapter.converseReliably(ping, async (ms) => {
    sleeps.push(ms);
  });
  assert.equal(response.output.message.content[0] && "text" in response.output.message.content[0]
    ? response.output.message.content[0].text
    : "", "cheap");
  assert.deepEqual(sleeps, [100, 200]);
  assert.deepEqual(scripted.calls.map((call) => call.modelId), ["cheap", "cheap", "cheap"]);
  assert.equal(adapter.currentModelId(), "cheap");
});

test("three model failures become a stalled-style error and do not step the ladder", async () => {
  const scripted = new ScriptedBedrockClient(() => {
    throw new Error("bedrock unavailable");
  });
  const adapter = new ModelAdapter(scripted, settings(["cheap", "big"]), region);
  await assert.rejects(
    () => adapter.converseReliably(ping, async () => undefined),
    (error: unknown) => error instanceof ModelCallError && error.attempts === 3,
  );
  assert.equal(scripted.calls.length, 3);
  assert.equal(adapter.currentModelId(), "cheap");
});

test("a recorded Converse response plays through the same client interface", async () => {
  const fixture = fileURLToPath(new URL("../../fixtures/bedrock/chief-draft.json", import.meta.url));
  const recorded = new RecordedBedrockClient(loadRecordedResponse(fixture));
  const adapter = new ModelAdapter(scriptedLadderClient(recorded), settings(["openai.gpt-oss-20b-1:0"]), region);
  const response = await adapter.converse(ping);
  assert.equal(response.stopReason, "tool_use");
  const block = response.output.message.content[0];
  assert.ok(block && "toolUse" in block);
  assert.equal(block.toolUse.name, "write_work_item");
  assert.equal(recorded.calls[0]?.modelId, "openai.gpt-oss-20b-1:0");
  assert.equal(recorded.calls[0]?.region, region);
});

function scriptedLadderClient(inner: { converse(request: ConverseRequest): Promise<ConverseResponse>; calls: ConverseRequest[] }) {
  return inner;
}

test("fake mode does not construct the AWS client", async () => {
  let constructed = false;
  const fake = new ScriptedBedrockClient((request) => ok(request.modelId));
  const client = createBedrockClient({ mode: "fake", region, profile: "gday" }, fake, () => {
    constructed = true;
    throw new Error("AWS client should not be constructed");
  });
  await client.converse({ ...ping, modelId: "cheap", region });
  assert.equal(constructed, false);
});

test("aws mode sends Converse in ap-southeast-2 with toolConfig and the configured profile", async () => {
  let seen: { region?: string; profile?: string } = {};
  let command: ConverseCommand | undefined;
  const client = new AwsBedrockConverseClient({
    region,
    profile: "gday",
    createSdk: (options) => {
      seen = options;
      return {
        async send(next: ConverseCommand): Promise<ConverseCommandOutput> {
          command = next;
          return {
            $metadata: {},
            metrics: { latencyMs: 1 },
            stopReason: "tool_use",
            output: {
              message: {
                role: "assistant",
                content: [{ toolUse: { toolUseId: "t1", name: "write_work_item", input: { why: "recorded" } } }],
              },
            },
            usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 },
          };
        },
      };
    },
  });
  const response = await client.converse({
    modelId: "openai.gpt-oss-20b-1:0",
    region,
    system: "Team: payments",
    messages: [{ role: "user", content: [{ text: "draft a spec" }] }],
    tools: [{ name: "write_work_item", description: "Write a spec", inputSchema: { type: "object", properties: { why: { type: "string" } } } }],
  });
  assert.equal(seen.region, "ap-southeast-2");
  assert.equal(seen.profile, "gday");
  assert.ok(command instanceof ConverseCommand);
  assert.equal(command?.input.modelId, "openai.gpt-oss-20b-1:0");
  assert.equal(command?.input.system?.[0]?.text, "Team: payments");
  assert.equal(command?.input.toolConfig?.tools?.[0]?.toolSpec?.name, "write_work_item");
  assert.equal(command?.input.toolConfig?.toolChoice, undefined);
  const schema = command?.input.toolConfig?.tools?.[0]?.toolSpec?.inputSchema?.json as { type?: string } | undefined;
  assert.equal(schema?.type, "object");
  const block = response.output.message.content[0];
  assert.ok(block && "toolUse" in block);
  assert.equal(block.toolUse.input.why, "recorded");
  client.destroy();
});

test("toolChoice is forwarded only when the request sets it", async () => {
  let command: ConverseCommand | undefined;
  const client = new AwsBedrockConverseClient({
    region,
    profile: "gday",
    createSdk: () => ({
      async send(next: ConverseCommand): Promise<ConverseCommandOutput> {
        command = next;
        return {
          $metadata: {},
          metrics: { latencyMs: 1 },
          stopReason: "end_turn",
          output: { message: { role: "assistant", content: [{ text: "ok" }] } },
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        };
      },
    }),
  });
  await client.converse({
    modelId: "anthropic.claude-3-haiku-20240307-v1:0",
    region,
    messages: [{ role: "user", content: [{ text: "ping" }] }],
    tools: [{ name: "render", description: "Render", inputSchema: { type: "object" } }],
    toolChoice: { mode: "tool", name: "render" },
  });
  assert.deepEqual(command?.input.toolConfig?.toolChoice, { tool: { name: "render" } });
  await client.converse({
    modelId: "openai.gpt-oss-20b-1:0",
    region,
    messages: [{ role: "user", content: [{ text: "ping" }] }],
    tools: [{ name: "render", description: "Render", inputSchema: { type: "object" } }],
    toolChoice: { mode: "any" },
  });
  assert.deepEqual(command?.input.toolConfig?.toolChoice, { any: {} });
  client.destroy();
});

test("the real SDK client is built for ap-southeast-2 and is not invoked", async () => {
  const sdk = defaultCreateAwsSdk({ region, profile: "gday" });
  assert.equal(await sdk.config.region(), "ap-southeast-2");
  sdk.destroy();
});

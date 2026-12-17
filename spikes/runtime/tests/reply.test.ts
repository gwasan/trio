import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ConverseCommand, type ConverseCommandOutput } from "@aws-sdk/client-bedrock-runtime";
import fc from "fast-check";
import type { AgentSettings } from "../src/config.js";
import { createChiefAgent, runChiefTurn } from "../src/chief/agent.js";
import { SqliteTeamMemory } from "../src/memory.js";
import { ModelAdapter } from "../src/model/adapter.js";
import { AwsBedrockConverseClient } from "../src/model/aws-client.js";
import { ScriptedBedrockClient } from "../src/model/fake-client.js";
import { RegistryClient, type ModelProvider } from "../src/model/registry.js";
import { isSentence, normaliseProviderResponse, replyProblems } from "../src/model/reply.js";
import { SpendMeter } from "../src/model/spend.js";
import type { ConverseRequest, ConverseResponse } from "../src/model/types.js";

const seed = 20261216;
const runs = 100;
const region = "ap-southeast-2";
const fixtureDir = fileURLToPath(new URL("../../fixtures/bedrock/", import.meta.url));
const first = "openai.gpt-oss-20b-1:0";
const second = "qwen.qwen3-coder-30b-a3b-v1:0";
const prices = {
  [first]: { inputPerMillion: 1, outputPerMillion: 0 },
  [second]: { inputPerMillion: 1, outputPerMillion: 0 },
};

function loadFixture(name: string): unknown {
  return JSON.parse(readFileSync(join(fixtureDir, name), "utf8")) as unknown;
}

function settings(names: readonly string[]): AgentSettings {
  return {
    framework: "test",
    modelLadder: names.map((name) => ({ provider: "bedrock", name })),
    stepUpAfterFailures: 1,
  };
}

function metered(client: ScriptedBedrockClient | RegistryClient): SpendMeter {
  return new SpendMeter(client, prices, 100);
}

function model(client: ScriptedBedrockClient | RegistryClient, names: readonly string[]): { adapter: ModelAdapter; meter: SpendMeter } {
  const meter = metered(client);
  return { adapter: new ModelAdapter(meter, settings(names), region), meter };
}

function textOf(response: ConverseResponse): string {
  return response.output.message.content.map((block) => ("text" in block ? block.text : "")).join("");
}

function userText(request: ConverseRequest): string {
  const message = request.messages.at(-1);
  const block = message?.content[0];
  return message?.role === "user" && block && "text" in block ? block.text : "";
}

function sentenceResponse(text: string): ConverseResponse {
  return {
    stopReason: "end_turn",
    output: { message: { role: "assistant", content: [{ text }] } },
    usage: { inputTokens: 1_000_000, outputTokens: 1 },
  };
}

function ask(): { messages: [{ role: "user"; content: [{ text: string }] }] } {
  return { messages: [{ role: "user", content: [{ text: "Draft the spec." }] }] };
}

test("recorded gpt-oss replies are not accepted as chief answers", async () => {
  const empty = loadFixture("gpt-oss-empty-object.json");
  const tool = loadFixture("gpt-oss-tool-result.json");
  assert.equal(replyProblems(normaliseProviderResponse(empty)).length > 0, true);
  assert.equal(replyProblems(normaliseProviderResponse(tool)).length > 0, true);
  assert.equal(isSentence("{}"), false);
  assert.equal(isSentence('{"status":"written","memoryId":"009b27de-0000-4000-8000-000000000001","checks":5}'), false);
  const queue = [empty, tool, sentenceResponse("The refund spec is drafted.")];
  const calls: ConverseRequest[] = [];
  const provider: ModelProvider = {
    async converse(request) {
      calls.push(structuredClone(request));
      const next = queue.shift();
      if (next === undefined) throw new Error("no response");
      return next as ConverseResponse;
    },
  };
  const registry = new RegistryClient(async () => new Map([["bedrock", provider]]));
  const meter = metered(registry);
  const response = await new ModelAdapter(meter, settings([first]), region).answer(ask());
  assert.equal(textOf(response), "The refund spec is drafted.");
  assert.equal(textOf(response).includes("{}"), false);
  assert.equal(textOf(response).includes("memoryId"), false);
  assert.equal(calls.length, 3);
  assert.equal(meter.spentUsd(), 3);
  assert.match(userText(calls[1]!), /output\.message\.content\[0\]\.text/);
  assert.equal(userText(calls[1]!).includes("{}"), false);
  assert.equal(userText(calls[1]!).includes("memoryId"), false);
});

test("a recorded channel tool call keeps its input and is a tool turn", () => {
  for (const name of ["gpt-oss-channel-tool.json", "gpt-oss-harmony-text.json"]) {
    const once = normaliseProviderResponse(loadFixture(name));
    assert.deepEqual(normaliseProviderResponse(once), once);
    assert.equal(replyProblems(once).length, 0);
    const tool = once.output.message.content.find((block) => "toolUse" in block);
    assert.equal(tool !== undefined && "toolUse" in tool && tool.toolUse.name === "write_work_item", true);
    assert.equal(
      tool !== undefined && "toolUse" in tool && tool.toolUse.input.why === "Refuse a refund over the paid amount",
      true,
    );
  }
});

test("the AWS adapter normalises a recorded string tool input", async () => {
  const recorded = loadFixture("gpt-oss-channel-tool.json") as {
    output: { message: { content: Array<{ toolUse: { toolUseId: string; name: string; input: string } }> } };
  };
  const block = recorded.output.message.content[0]?.toolUse;
  assert.ok(block);
  const client = new AwsBedrockConverseClient({
    region,
    createSdk: () => ({
      async send(command: ConverseCommand): Promise<ConverseCommandOutput> {
        assert.equal(command instanceof ConverseCommand, true);
        return {
          $metadata: {},
          stopReason: "tool_use",
          output: { message: { role: "assistant", content: [{ toolUse: block }] } },
          usage: { inputTokens: 1, outputTokens: 1 },
        } as ConverseCommandOutput;
      },
    }),
  });
  const response = await client.converse({
    modelId: first,
    region,
    messages: [{ role: "user", content: [{ text: "Draft the spec." }] }],
  });
  const tool = response.output.message.content[0];
  assert.equal(tool !== undefined && "toolUse" in tool && tool.toolUse.name === "write_work_item", true);
  assert.equal(
    tool !== undefined && "toolUse" in tool && tool.toolUse.input.why === "Refuse a refund over the paid amount",
    true,
  );
  client.destroy();
});

test("gpt-oss reasoning is kept and a tool call beside it is the turn", async () => {
  const sent: ConverseCommand[] = [];
  const client = new AwsBedrockConverseClient({
    region,
    createSdk: () => ({
      async send(command: ConverseCommand): Promise<ConverseCommandOutput> {
        sent.push(command);
        return {
          $metadata: {},
          stopReason: "tool_use",
          output: {
            message: {
              role: "assistant",
              content: [
                { reasoningContent: { reasoningText: { text: "Call the spec tool." } } },
                {
                  toolUse: {
                    toolUseId: "tool-1",
                    name: "write_work_item",
                    input: { why: "Refunds", checks: [] },
                  },
                },
              ],
            },
          },
          usage: { inputTokens: 4, outputTokens: 2 },
        } as ConverseCommandOutput;
      },
    }),
  });
  const response = await client.converse({
    modelId: first,
    region,
    maxTokens: 2048,
    messages: [{ role: "user", content: [{ text: "Draft the spec." }] }],
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.input.outputConfig, undefined);
  const tool = response.output.message.content.find((block) => "toolUse" in block);
  assert.equal(tool !== undefined && "toolUse" in tool && tool.toolUse.name === "write_work_item", true);
  client.destroy();
});

test("an invalid reply steps one ladder rung after two retries and meters every attempt", async () => {
  let seen = 0;
  const client = new ScriptedBedrockClient((request) => {
    seen += 1;
    if (seen < 4) return sentenceResponse("{}");
    assert.equal(request.modelId, second);
    return sentenceResponse("The orders spec is drafted.");
  });
  const meter = metered(client);
  const sleeps: number[] = [];
  const response = await new ModelAdapter(meter, settings([first, second]), region).answer(ask(), async (ms) => {
    sleeps.push(ms);
  });
  assert.deepEqual(client.calls.map((call) => call.modelId), [first, first, first, second]);
  assert.deepEqual(sleeps, []);
  assert.equal(meter.spentUsd(), 4);
  assert.equal(textOf(response), "The orders spec is drafted.");
  assert.match(userText(client.calls[1]!), /output\.message\.content\[0\]\.text/);
  assert.equal(userText(client.calls[1]!).includes("{}"), false);
  assert.equal(client.calls[3]?.messages.length, 1);
});

test("the chief of staff does not answer with an empty object", async () => {
  let seen = 0;
  const client = new ScriptedBedrockClient(() => {
    seen += 1;
    return seen < 3 ? sentenceResponse("{}") : sentenceResponse("The refund spec is drafted with acceptance checks.");
  });
  const meter = metered(client);
  const root = mkdtempSync(join(tmpdir(), "trio-chief-"));
  const memory = new SqliteTeamMemory(join(root, "memory.sqlite"));
  try {
    const agent = createChiefAgent({
      team: "payments",
      adapter: new ModelAdapter(meter, settings([first]), region),
      memory,
      drafts: { drafts: [] },
      sleep: async () => undefined,
    });
    const reply = await runChiefTurn(agent, "payments", "Draft a refund spec");
    assert.equal(reply.includes("{}"), false);
    assert.match(reply, /acceptance checks/);
    assert.equal(client.calls.length >= 3, true);
    assert.equal(meter.spentUsd(), client.calls.length);
  } finally {
    memory.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("property: a sentence is returned once and every invalid reply is metered", async () => {
  const badText = fc.oneof(
    fc.constant("{}"),
    fc.constant("[]"),
    fc.constant(""),
    fc.constant("   "),
    fc.stringMatching(/^[0-9]{1,6}$/),
    fc.stringMatching(/^\{"[a-z]{1,6}":[0-9]{1,3}\}$/),
  );
  await fc.assert(
    fc.asyncProperty(
      fc.array(badText, { maxLength: 5 }),
      fc.stringMatching(/^[A-Za-z][A-Za-z0-9 ]{0,30}$/),
      async (bad, sentence) => {
        assert.equal(bad.every((text) => !isSentence(text)), true);
        const queue = [...bad, sentence];
        const client = new ScriptedBedrockClient(() => sentenceResponse(queue.shift() ?? sentence));
        const { adapter, meter } = model(client, [first, second]);
        const response = await adapter.answer(ask());
        assert.equal(client.calls.length, bad.length + 1);
        assert.equal(meter.spentUsd(), bad.length + 1);
        assert.equal(client.calls.at(-1)?.modelId, bad.length < 3 ? first : second);
        assert.equal(textOf(response), sentence);
        assert.equal(textOf(response).includes("{}"), false);
        client.calls.forEach((call, index) => {
          if (index % 3 === 0) {
            assert.equal(call.messages.length, 1);
            return;
          }
          assert.match(userText(call), /output\.message\.content\[0\]\.text/);
          assert.equal(userText(call).includes("{}"), false);
          assert.equal(userText(call).includes("memoryId"), false);
        });
      },
    ),
    { seed, numRuns: runs },
  );
});

test("property: channel suffixes and string inputs normalise once", () => {
  fc.assert(
    fc.property(
      fc.stringMatching(/^[a-z][a-z0-9]{0,8}$/),
      fc.stringMatching(/^[A-Za-z0-9 ]{1,24}$/),
      (channel, why) => {
        const raw = {
          stopReason: "tool_use",
          output: {
            message: {
              role: "assistant",
              content: [{
                toolUse: {
                  toolUseId: "call-1",
                  name: `functions.write_work_item<|${channel}|>json`,
                  input: JSON.stringify({ why }),
                },
              }],
            },
          },
          usage: { inputTokens: 3, outputTokens: 1 },
        };
        const once = normaliseProviderResponse(raw);
        assert.deepEqual(normaliseProviderResponse(once), once);
        assert.equal(replyProblems(once).length, 0);
        const tool = once.output.message.content[0];
        assert.equal(tool !== undefined && "toolUse" in tool && tool.toolUse.name === "write_work_item", true);
        assert.equal(tool !== undefined && "toolUse" in tool && tool.toolUse.input.why === why, true);
        assert.equal(once.usage?.inputTokens, 3);
      },
    ),
    { seed, numRuns: runs },
  );
});

test("property: exhausted invalid replies escalate and then fail closed", async () => {
  await fc.assert(
    fc.asyncProperty(fc.stringMatching(/^[a-z]{3,8}$/), async (token) => {
      const bad = `{"token":"${token}"}`;
      const client = new ScriptedBedrockClient(() => sentenceResponse(bad));
      const { adapter, meter } = model(client, [first, second]);
      await assert.rejects(
        () => adapter.answer(ask()),
        (error: unknown) => {
          const message = error instanceof Error ? error.message : "";
          assert.equal(message.includes(bad), false);
          assert.equal(message.includes("{}"), false);
          assert.match(message, /Model call failed after 6 attempts/);
          return true;
        },
      );
      assert.equal(client.calls.length, 6);
      assert.equal(meter.spentUsd(), 6);
      assert.deepEqual(
        client.calls.map((call) => call.modelId),
        [first, first, first, second, second, second],
      );
      assert.equal(adapter.currentModelId(), first);
      for (const call of client.calls) {
        if (call.messages.length === 1) continue;
        assert.equal(userText(call).includes(bad), false);
        assert.match(userText(call), /output\.message\.content\[0\]\.text/);
      }
    }),
    { seed, numRuns: runs },
  );
});

import assert from "node:assert/strict";
import { test } from "node:test";

import { setLogger } from "@google/adk";
import { trace } from "@opentelemetry/api";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";

import { handOff } from "../src/a2a/handoff.js";
import { startContractServer } from "../src/a2a/stub-server.js";
import { ModelAdapter } from "../src/model/adapter.js";
import { ScriptedBedrockClient } from "../src/model/fake-client.js";
import { startTelemetry } from "../src/telemetry.js";

setLogger(null);

test("telemetry stays off without OTEL_EXPORTER_OTLP_ENDPOINT", async () => {
  const previous = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  try {
    assert.equal(await startTelemetry(), false);
  } finally {
    if (previous === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = previous;
  }
});

test("a provider call and an agent handoff record spans on an in-memory exporter", async () => {
  const memory = new InMemorySpanExporter();
  const provider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter: memory })],
  });
  trace.setGlobalTracerProvider(provider);
  const bedrock = new ScriptedBedrockClient(() => ({
    stopReason: "end_turn",
    output: { message: { role: "assistant", content: [{ text: "ok" }] } },
    usage: { inputTokens: 11, outputTokens: 7 },
    cost: 0.02,
  }));
  const adapter = new ModelAdapter(
    bedrock,
    {
      framework: "google-adk",
      modelLadder: [{ provider: "bedrock", name: "openai.gpt-oss-20b-1:0" }],
      stepUpAfterFailures: 1,
    },
    "ap-southeast-2",
  );
  const engineer = await startContractServer({
    name: "engineer",
    description: "Stub engineer.",
    skill: "build",
    requests: [],
    handle: () => ({ ok: true }),
  });
  try {
    await adapter.converse({ messages: [{ role: "user", content: [{ text: "hi" }] }] });
    const body = await handOff({ name: "engineer", cardUrl: engineer.url, task: { ping: true } });
    assert.match(body, /"ok":true/);
    const spans = memory.getFinishedSpans();
    const model = spans.find((span) => span.name === "model.call");
    assert.ok(model, spans.map((span) => span.name).join(","));
    assert.equal(model.attributes.provider, "bedrock");
    assert.equal(model.attributes.model, "openai.gpt-oss-20b-1:0");
    assert.equal(model.attributes["tokens.in"], 11);
    assert.equal(model.attributes["tokens.out"], 7);
    assert.equal(model.attributes.cost, 0.02);
    const handoff = spans.find((span) => span.name === "agent.handoff");
    assert.ok(handoff);
    assert.equal(handoff.attributes.agent, "engineer");
  } finally {
    await engineer.close();
    await provider.shutdown();
  }
});

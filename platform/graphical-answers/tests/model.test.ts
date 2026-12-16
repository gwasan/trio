import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { SpanStatusCode, trace, type Tracer, type TracerProvider } from "@opentelemetry/api";

import { loadCatalog } from "../src/catalog.ts";
import { moduleRoot } from "../src/paths.ts";
import { surface } from "../src/messages.ts";
import {
  PLAIN_REJECTED,
  TOOL_ARGUMENTS_REJECTED,
  composeWithTransport,
  liveModel,
  stripReasoning,
  type ModelTransport,
  type TransportRequest,
  type TransportResponse,
} from "../src/model.ts";
import { providerSelection } from "../src/provider.ts";
import { validateCatalog } from "../src/schema.ts";
import { GRAPHICAL_FAILURE, recordGraphicalFailure } from "../src/telemetry.ts";

const catalog = loadCatalog(join(moduleRoot(), "catalog/components.yaml"));
const prompt = { catalog, text: "how many specs are there", callTool: async () => ({ rows: [] }) };
const rendered = surface([{ id: "root", component: "Stat", label: "specs", value: "4" }], "specs");

function recorded(name: string): TransportResponse {
  return JSON.parse(readFileSync(join(moduleRoot(), "fixtures", "model", name), "utf8")) as TransportResponse;
}

function transport(reply: (request: TransportRequest, call: number) => TransportResponse | Promise<TransportResponse>): {
  client: ModelTransport;
  seen: TransportRequest[];
} {
  const seen: TransportRequest[] = [];
  const client: ModelTransport = {
    modelId: "recorded",
    provider: "bedrock",
    region: "ap-southeast-2",
    async converse(request) {
      seen.push(request);
      return reply(request, seen.length);
    },
  };
  return { client, seen };
}

test("a reasoning prefix is stripped and is not accepted as the answer", async () => {
  const payload = recorded("reasoning-prefix.json");
  const text = payload.output.message.content[0];
  assert.ok(text !== undefined && "text" in text);
  const stripped = stripReasoning(text.text);
  assert.equal(stripped.includes("<reasoning>"), false);
  assert.equal(stripped.startsWith("{"), true);
  const { client, seen } = transport(() => payload);
  const result = await composeWithTransport(client, prompt);
  assert.equal(result, undefined);
  assert.equal(seen.length, 3);
  const follow = JSON.stringify(seen[1]?.messages);
  assert.equal(follow.includes("<reasoning>"), false);
  assert.match(follow, new RegExp(PLAIN_REJECTED));
});

test("reasoning text followed by a valid render tool returns only the catalog messages", async () => {
  const valid: TransportResponse = {
    stopReason: "tool_use",
    output: {
      message: {
        role: "assistant",
        content: [
          {
            toolUse: {
              toolUseId: "ok",
              name: "render",
              input: { title: "specs", components: [{ id: "root", component: "Stat", label: "specs", value: "4" }] },
            },
          },
        ],
      },
    },
  };
  const { client, seen } = transport((_request, call) => (call === 1 ? recorded("reasoning-prefix.json") : valid));
  const result = await composeWithTransport(client, prompt);
  assert.equal(validateCatalog(result), true);
  assert.deepEqual(result, rendered);
  assert.equal(JSON.stringify(seen[1]?.messages).includes("<reasoning>"), false);
});

test("broken tool arguments are not resent and retries stop at two", async () => {
  const payload = recorded("broken-arguments.json");
  const { client, seen } = transport(() => payload);
  const result = await composeWithTransport(client, prompt);
  assert.equal(result, undefined);
  assert.equal(seen.length, 3);
  for (const request of seen) {
    const messages = JSON.stringify(request.messages);
    assert.equal(messages.includes("toolUse"), false);
    assert.equal(messages.includes('"{"'), false);
  }
  assert.match(JSON.stringify(seen[1]?.messages), new RegExp(TOOL_ARGUMENTS_REJECTED.replace(".", "\\.")));
});

test("a valid data tool is returned to the model and render then succeeds", async () => {
  let called = "";
  const local = {
    ...prompt,
    callTool: async (name: string) => {
      called = name;
      return { rows: [] };
    },
  };
  const { client, seen } = transport((_request, call) => {
    if (call === 1) {
      return {
        stopReason: "tool_use",
        output: {
          message: {
            role: "assistant",
            content: [{ toolUse: { toolUseId: "data-1", name: "list_specs", input: {} } }],
          },
        },
      };
    }
    return {
      stopReason: "tool_use",
      output: {
        message: {
          role: "assistant",
          content: [
            {
              toolUse: {
                toolUseId: "ok",
                name: "render",
                input: { title: "specs", components: [{ id: "root", component: "Stat", label: "specs", value: "4" }] },
              },
            },
          ],
        },
      },
    };
  });
  const result = await composeWithTransport(client, local);
  assert.equal(called, "list_specs");
  assert.equal(validateCatalog(result), true);
  const sent = JSON.stringify(seen[1]?.messages);
  assert.match(sent, /list_specs/);
  assert.equal(sent.includes('"{"'), false);
});

test("a provider error is a failed attempt and the next request does not repeat tool arguments", async () => {
  const { client, seen } = transport((_request, call) => {
    if (call === 1) throw new Error("ValidationException malformed tool use input {");
    return {
      stopReason: "tool_use",
      output: {
        message: {
          role: "assistant",
          content: [
            {
              toolUse: {
                toolUseId: "ok",
                name: "render",
                input: { title: "specs", components: [{ id: "root", component: "Stat", label: "specs", value: "4" }] },
              },
            },
          ],
        },
      },
    };
  });
  const result = await composeWithTransport(client, prompt);
  assert.equal(validateCatalog(result), true);
  assert.equal(seen.length, 2);
  const follow = (seen[1]?.messages ?? [])
    .flatMap((message) => message.content.map((block) => ("text" in block ? block.text : "toolUse")))
    .join("\n");
  assert.equal(follow.includes("{"), false);
  assert.equal(follow.includes("toolUse"), false);
  assert.match(follow, /The model call failed/);
});

test("liveModel follows TRIO_PROVIDER and stays off without it", () => {
  const saved = {
    TRIO_PROVIDER: process.env.TRIO_PROVIDER,
    TRIO_BEDROCK_MODE: process.env.TRIO_BEDROCK_MODE,
    TRIO_BASE_URL: process.env.TRIO_BASE_URL,
    TRIO_API_KEY: process.env.TRIO_API_KEY,
    TRIO_API_KEY_ENV: process.env.TRIO_API_KEY_ENV,
  };
  try {
    delete process.env.TRIO_PROVIDER;
    delete process.env.TRIO_BEDROCK_MODE;
    delete process.env.TRIO_BASE_URL;
    delete process.env.TRIO_API_KEY;
    delete process.env.TRIO_API_KEY_ENV;
    assert.equal(providerSelection(), undefined);
    assert.equal(liveModel(), undefined);
    process.env.TRIO_API_KEY = "not-used";
    assert.equal(liveModel(), undefined);
    process.env.TRIO_PROVIDER = "bedrock";
    assert.equal(providerSelection()?.provider, "bedrock");
    assert.equal(typeof liveModel()?.compose, "function");
    delete process.env.TRIO_PROVIDER;
    process.env.TRIO_PROVIDER = "openai-compatible";
    assert.equal(liveModel(), undefined);
    process.env.TRIO_BASE_URL = "https://example.test/v1";
    process.env.TRIO_API_KEY_ENV = "TRIO_TEST_KEY";
    assert.equal(providerSelection()?.provider, "openai-compatible");
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("the graphical client does not keep its own completions endpoint", () => {
  const source = readFileSync(join(moduleRoot(), "src", "model.ts"), "utf8");
  const provider = readFileSync(join(moduleRoot(), "src", "provider.ts"), "utf8");
  assert.equal(source.includes("chat/completions"), false);
  assert.equal(source.includes("Bearer"), false);
  assert.equal(source.includes("spikes/runtime"), false);
  assert.equal(provider.includes("createProviderRegistry"), true);
  assert.equal(provider.includes("SpendMeter"), true);
  assert.equal(provider.includes("chat/completions"), false);
});

test("a failed graphical answer sets an OpenTelemetry attribute", () => {
  const spans: { attributes: Record<string, string>; status: number }[] = [];
  const tracer = {
    startSpan(name: string) {
      const span = new CapturedSpan(spans);
      void name;
      return span;
    },
    startActiveSpan() {
      throw new Error("unused");
    },
  };
  trace.setGlobalTracerProvider({ getTracer: () => tracer as unknown as Tracer } as TracerProvider);
  recordGraphicalFailure();
  assert.equal(spans[0]?.attributes["graphical.outcome"], "failed");
  assert.equal(spans[0]?.status, SpanStatusCode.ERROR);
  assert.equal(GRAPHICAL_FAILURE.includes("<"), false);
});

class CapturedSpan {
  readonly attributes: Record<string, string> = {};
  status = 0;
  private readonly spans: { attributes: Record<string, string>; status: number }[];

  constructor(spans: { attributes: Record<string, string>; status: number }[]) {
    this.spans = spans;
  }

  spanContext() {
    return { traceId: "1".repeat(32), spanId: "2".repeat(16), traceFlags: 1 };
  }

  setAttribute(key: string, value: string): this {
    this.attributes[key] = value;
    return this;
  }

  setAttributes(value: unknown): this {
    void value;
    return this;
  }

  addEvent(name: string): this {
    void name;
    return this;
  }

  addLink(link: unknown): this {
    void link;
    return this;
  }

  addLinks(links: unknown): this {
    void links;
    return this;
  }

  setStatus(status: { code: number }): this {
    this.status = status.code;
    return this;
  }

  updateName(name: string): this {
    void name;
    return this;
  }

  end(): void {
    this.spans.push({ attributes: this.attributes, status: this.status });
  }

  isRecording(): boolean {
    return true;
  }

  recordException(error: unknown): void {
    void error;
  }
}

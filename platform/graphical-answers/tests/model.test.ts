import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
import { writeReplyLog } from "../src/measure.ts";
import { adaptRegistryResponse, normaliseRenderInput, providerSelection } from "../src/provider.ts";
import { acceptRenderInput, explainRenderInput, validateCatalog } from "../src/schema.ts";
import { GRAPHICAL_FAILURE, recordGraphicalFailure } from "../src/telemetry.ts";

const catalog = loadCatalog(join(moduleRoot(), "catalog/components.yaml"));
function fourRows(): { title: string; rows: { id: string; values: { summary: string } }[] } {
  return { title: "Features", rows: ["s1", "s2", "s3", "s4"].map((id) => ({ id, values: { summary: id } })) };
}

function dataCall(): TransportResponse {
  return {
    stopReason: "tool_use",
    output: { message: { role: "assistant", content: [{ toolUse: { toolUseId: "data-1", name: "list_specs", input: {} } }] } },
  };
}

const prompt = { catalog, text: "how many specs are there", callTool: async () => fourRows() };
const rendered = surface([{ id: "root", component: "Stat", label: "specs", value: "4" }], "specs");

function recorded(name: string): TransportResponse {
  return JSON.parse(readFileSync(join(moduleRoot(), "fixtures", "model", name), "utf8")) as TransportResponse;
}

function transport(
  reply: (request: TransportRequest, call: number) => TransportResponse | Promise<TransportResponse>,
  options?: { modelId?: string; provider?: string },
): {
  client: ModelTransport;
  seen: TransportRequest[];
} {
  const seen: TransportRequest[] = [];
  const client: ModelTransport = {
    modelId: options?.modelId ?? "recorded",
    provider: options?.provider ?? "bedrock",
    region: "ap-southeast-2",
    async converse(request) {
      seen.push(request);
      return reply(request, seen.length);
    },
  };
  return { client, seen };
}

function toolInput(response: TransportResponse): Record<string, unknown> | undefined {
  const block = response.output.message.content[0];
  if (block === undefined || !("toolUse" in block) || typeof block.toolUse.input !== "object" || block.toolUse.input === null) return undefined;
  return block.toolUse.input as Record<string, unknown>;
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
  const { client, seen } = transport((_request, call) => {
    if (call === 1) return recorded("reasoning-prefix.json");
    if (call === 2) return dataCall();
    return valid;
  });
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
      return fourRows();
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
    if (call === 2) return dataCall();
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
  assert.equal(seen.length, 3);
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

test("a recorded type field is renamed at the provider boundary before validation", async () => {
  const raw = recorded("type-instead-of-component.json");
  assert.equal(acceptRenderInput(toolInput(raw) ?? {}), undefined);
  const adapted = adaptRegistryResponse(raw);
  assert.ok(adapted !== undefined);
  assert.equal(adapted.usage?.inputTokens, 10);
  assert.equal(adapted.usage?.outputTokens, 5);
  const { client, seen } = transport((_request, call) => (call === 1 ? dataCall() : adapted));
  const result = await composeWithTransport(client, prompt);
  assert.equal(validateCatalog(result), true);
  assert.deepEqual(result, rendered);
  assert.equal(seen.length, 2);
});

test("a recorded nested props object is lifted at the provider boundary", async () => {
  const raw = recorded("nested-props.json");
  assert.equal(acceptRenderInput(toolInput(raw) ?? {}), undefined);
  const adapted = adaptRegistryResponse(raw);
  assert.ok(adapted !== undefined);
  const { client, seen } = transport((_request, call) => (call === 1 ? dataCall() : adapted));
  const result = await composeWithTransport(client, prompt);
  assert.equal(validateCatalog(result), true);
  assert.deepEqual(result, rendered);
  assert.equal(seen.length, 2);
});

test("a recorded components string is parsed at the provider boundary", async () => {
  const raw = recorded("components-string.json");
  const input = toolInput(raw);
  assert.equal(typeof input?.components, "string");
  assert.equal(acceptRenderInput(input ?? {}), undefined);
  const adapted = adaptRegistryResponse(raw);
  assert.ok(adapted !== undefined);
  const { client, seen } = transport((_request, call) => (call === 1 ? dataCall() : adapted));
  const result = await composeWithTransport(client, prompt);
  assert.equal(validateCatalog(result), true);
  assert.deepEqual(result, rendered);
  assert.equal(seen.length, 2);
});

test("a recorded tool name suffix is stripped at the provider boundary", async () => {
  const raw = recorded("tool-name-suffix.json");
  const { client: rawClient, seen: rawSeen } = transport(() => raw);
  assert.equal(await composeWithTransport(rawClient, prompt), undefined);
  assert.equal(rawSeen.length, 3);
  const adapted = adaptRegistryResponse(raw);
  assert.ok(adapted !== undefined);
  const block = adapted.output.message.content[0];
  assert.ok(block !== undefined && "toolUse" in block);
  assert.equal(block.toolUse.name, "render");
  const { client, seen } = transport((_request, call) => (call === 1 ? dataCall() : adapted));
  const result = await composeWithTransport(client, prompt);
  assert.equal(validateCatalog(result), true);
  assert.deepEqual(result, rendered);
  assert.equal(seen.length, 2);
});

test("retry feedback names the path and an unknown action", async () => {
  const input = {
    title: "Merged pull requests",
    components: [
      {
        id: "root",
        component: "Table",
        title: "Merged pull requests",
        columns: ["title"],
        rows: [{ id: "r1", cells: ["one"] }],
        action: "open_pr",
      },
    ],
  };
  assert.equal(acceptRenderInput(input), undefined);
  const explained = explainRenderInput(input).join("; ");
  assert.match(explained, /components\[0\]\.action: unknown action 'open_pr'/);
  assert.match(explained, /allowed: .*show_state.*open_row.*submit_form/);
  assert.equal(explained.includes("did not match the catalog schema"), false);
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
  const { client, seen } = transport((_request, call) => {
    if (call === 1) {
      return { stopReason: "tool_use", output: { message: { role: "assistant", content: [{ toolUse: { toolUseId: "bad", name: "render", input } }] } } };
    }
    if (call === 2) return dataCall();
    return valid;
  });
  const result = await composeWithTransport(client, prompt);
  assert.equal(validateCatalog(result), true);
  assert.equal(seen.length, 3);
  const follow = JSON.stringify(seen[1]?.messages);
  assert.match(follow, /components\[0\]\.action: unknown action 'open_pr'/);
  assert.equal(follow.includes("did not match the catalog schema"), false);
});

test("retry feedback names a type field when the boundary has not rewritten it", () => {
  const explained = explainRenderInput({ title: "Answer", components: [{ id: "root", type: "Table" }] });
  assert.ok(explained.includes("components[0]: missing 'component'; found 'type'"));
});

test("the prompt shows one catalog example and bedrock asks for a tool", async () => {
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
  const { client, seen } = transport((_request, call) => (call === 1 ? dataCall() : valid));
  assert.equal(validateCatalog(await composeWithTransport(client, prompt)), true);
  const request = seen[0];
  assert.ok(request !== undefined);
  assert.deepEqual(request.toolChoice, { mode: "any" });
  const renderTool = request.tools.find((tool) => tool.name === "render");
  assert.ok(renderTool !== undefined);
  assert.match(renderTool.description, /Use when/);
  assert.match(request.system, /Use when/);
  assert.ok(request.system.includes(catalog.layout));
  for (const component of catalog.components) {
    assert.equal(component.useWhen.length > 0, true, component.id);
    assert.ok(request.system.includes(component.useWhen), component.id);
  }
  const start = renderTool.description.indexOf("{");
  const end = renderTool.description.lastIndexOf("}");
  const example = JSON.parse(renderTool.description.slice(start, end + 1)) as { components: { component: string }[] };
  assert.equal(acceptRenderInput(example) !== undefined, true);
  assert.equal(example.components.length, 1);
  assert.equal(example.components[0]?.component === catalog.layout, false);
  assert.ok(request.system.includes(renderTool.description.slice(start, end + 1)));
  assert.match(request.system, /Form example/);
  assert.match(request.system, /event\.name/);
  const named = transport(() => valid, { modelId: "anthropic.claude-3-haiku-20240307-v1:0" });
  await composeWithTransport(named.client, prompt);
  assert.deepEqual(named.seen[0]?.toolChoice, { mode: "tool", name: "render" });
  const shaped = transport(() => valid, { provider: "openai-compatible" });
  await composeWithTransport(shaped.client, prompt);
  assert.equal(shaped.seen[0]?.toolChoice, undefined);
});

test("an unsupported tool choice is dropped without using a validation retry", async () => {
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
  const { client, seen } = transport((_request, call) => {
    if (call === 1) throw new Error("ValidationException: toolChoice is not supported for this model");
    if (call === 2) return dataCall();
    return valid;
  });
  assert.equal(validateCatalog(await composeWithTransport(client, prompt)), true);
  assert.equal(seen[0]?.toolChoice?.mode, "any");
  assert.equal(seen[1]?.toolChoice, undefined);
  assert.equal(seen.length, 3);
});

test("a grouped reply with a map of labels is normalised before validation", () => {
  const grouping = catalog.components.find((component) => component.cues.includes("big and small"));
  assert.ok(grouping !== undefined);
  const raw = {
    title: "Features",
    components: [
      {
        id: "list",
        component: grouping.id.toLowerCase(),
        title: "Features",
        groups: {
          big: [{ id: "a", label: "Alpha" }],
          small: [{ id: "b", label: "Beta" }],
        },
      },
    ],
  };
  assert.equal(acceptRenderInput(raw), undefined);
  const normalised = normaliseRenderInput(raw);
  assert.equal(validateCatalog(acceptRenderInput(normalised)), true);
  const titled = normaliseRenderInput({
    component: grouping.id,
    title: "Features",
    groups: [{ title: "big", rows: [{ id: "a", label: "Alpha" }] }],
  });
  assert.equal(validateCatalog(acceptRenderInput(titled)), true);
  const invented = normaliseRenderInput({
    title: "Features",
    components: [{ id: "root", component: grouping.id, title: "Features", groups: [{ name: "big", items: ["Alpha"] }] }],
  });
  assert.equal(acceptRenderInput(invented), undefined);
  const explained = explainRenderInput({
    title: "Features",
    components: [{ id: "root", component: grouping.id, title: "Features", groups: { big: ["Alpha"] } }],
  }).join("; ");
  assert.match(explained, /expected array/);
  assert.match(explained, /shape /);
});

test("numeric strings on a chart become numbers and an unknown component stays unknown", () => {
  const chart = catalog.components.find((component) => component.cues.includes("chart"));
  const diagram = catalog.components.find((component) => component.cues.includes("state machine"));
  assert.ok(chart !== undefined && diagram !== undefined);
  const normalised = normaliseRenderInput({
    title: "Sizes",
    components: [{ id: "chart", component: chart.id.toLowerCase(), title: "Sizes", kind: "bar", labels: ["big", "small"], values: ["3", "1"] }],
  });
  assert.equal(validateCatalog(acceptRenderInput(normalised)), true);
  const explained = explainRenderInput({
    title: "Work",
    components: [{ id: "root", component: "Diagram", title: "Work", text: "Work" }],
  }).join("; ");
  assert.match(explained, /unknown component 'Diagram'/);
  assert.match(explained, new RegExp(diagram.id));
});

test("the reply log records the raw call and the validation error", async () => {
  const input = { title: "specs", components: [{ id: "root", component: "Stat", label: "specs", value: "4" }], extra: "x" };
  const reply: TransportResponse = {
    stopReason: "tool_use",
    output: { message: { role: "assistant", content: [{ toolUse: { toolUseId: "bad", name: "render", input } }] } },
  };
  const log: { prompt: string; attempt: number; raw: unknown; errors: string[] }[] = [];
  const { client } = transport(() => reply);
  assert.equal(await composeWithTransport(client, { ...prompt, replyLog: log }), undefined);
  assert.equal(log.length, 3);
  assert.match(log[0]?.errors.join(" ") ?? "", /extra: unknown field 'extra'/);
  const file = join(mkdtempSync(join(tmpdir(), "trio-replies-")), "replies.jsonl");
  writeReplyLog(file, log, [{ id: "spec-count", text: prompt.text }]);
  const text = readFileSync(file, "utf8");
  assert.match(text, /spec-count/);
  assert.match(text, /unknown field 'extra'/);
  assert.match(text, /"extra":"x"/);
});

test("a number count is a string after the boundary and the catalog still wants text", () => {
  const count = catalog.components.find((component) => {
    const value = component.bind.value;
    return typeof value === "object" && value !== null && !Array.isArray(value) && (value as { count?: unknown }).count === true;
  });
  assert.ok(count !== undefined);
  const raw = { title: "specs", components: [{ id: "root", component: count.id, label: "specs", value: 4 }] };
  assert.equal(acceptRenderInput(raw), undefined);
  assert.equal(validateCatalog(acceptRenderInput(normaliseRenderInput(raw))), true);
});

test("a data tool row with values becomes cells in column order", () => {
  const table = catalog.components.find((component) => component.required.includes("columns") && component.required.includes("rows"));
  assert.ok(table !== undefined);
  const normalised = normaliseRenderInput({
    title: "Merged",
    components: [
      {
        id: "root",
        component: table.id,
        title: "Merged",
        columns: ["title", "number"],
        rows: [{ id: "18", values: { number: "18", title: "Record the fare" } }],
      },
    ],
  });
  const accepted = acceptRenderInput(normalised);
  assert.equal(validateCatalog(accepted), true);
  assert.match(JSON.stringify(accepted), /Record the fare/);
  assert.equal(JSON.stringify(accepted).includes('"values"'), false);
});

test("render before a data tool is ungrounded and one render call is required", async () => {
  const early: TransportResponse = {
    stopReason: "tool_use",
    output: {
      message: {
        role: "assistant",
        content: [
          { toolUse: { toolUseId: "a", name: "render", input: { title: "specs", components: [{ id: "root", component: "Stat", label: "specs", value: "99" }] } } },
          { toolUse: { toolUseId: "b", name: "render", input: { title: "specs", components: [{ id: "root", component: "Stat", label: "specs", value: "4" }] } } },
        ],
      },
    },
  };
  const valid: TransportResponse = {
    stopReason: "tool_use",
    output: {
      message: {
        role: "assistant",
        content: [{ toolUse: { toolUseId: "ok", name: "render", input: { title: "specs", components: [{ id: "root", component: "Stat", label: "specs", value: "4" }] } } }],
      },
    },
  };
  const { client, seen } = transport((_request, call) => {
    if (call === 1) return early;
    if (call === 2) return dataCall();
    return valid;
  });
  assert.equal(validateCatalog(await composeWithTransport(client, prompt)), true);
  const follow = JSON.stringify(seen[1]?.messages);
  assert.match(follow, /send exactly one render call/);
  assert.match(follow, /not grounded/);
});

test("a joined tool name lists the tools that exist", async () => {
  const { client, seen } = transport((_request, call) => {
    if (call === 1) {
      return {
        stopReason: "tool_use",
        output: { message: { role: "assistant", content: [{ toolUse: { toolUseId: "bad", name: "read_transitionslist_specs", input: {} } }] } },
      };
    }
    if (call === 2) return dataCall();
    return {
      stopReason: "tool_use",
      output: {
        message: {
          role: "assistant",
          content: [{ toolUse: { toolUseId: "ok", name: "render", input: { title: "specs", components: [{ id: "root", component: "Stat", label: "specs", value: "4" }] } } }],
        },
      },
    };
  });
  assert.equal(validateCatalog(await composeWithTransport(client, prompt)), true);
  const follow = JSON.stringify(seen[1]?.messages);
  assert.match(follow, /unknown tool 'read_transitionslist_specs'/);
  assert.match(follow, /available: .*list_specs/);
});

test("a string item uses the tool row id and an unknown label stays unresolved", async () => {
  const grouping = catalog.components.find((component) => component.cues.includes("big and small"));
  assert.ok(grouping !== undefined);
  const local = {
    ...prompt,
    callTool: async () => ({ title: "Features", rows: [{ id: "pay-1", values: { summary: "Record the fare", size: "big" } }] }),
  };
  const invented = {
    title: "Features",
    components: [{ id: "root", component: grouping.id, title: "Features", groups: [{ name: "big", items: ["Dark Mode UI"] }] }],
  };
  const known = {
    title: "Features",
    components: [{ id: "root", component: grouping.id, title: "Features", groups: [{ name: "big", items: ["pay-1"] }] }],
  };
  const { client, seen } = transport((_request, call) => {
    if (call === 1) return dataCall();
    if (call === 2) {
      return { stopReason: "tool_use", output: { message: { role: "assistant", content: [{ toolUse: { toolUseId: "bad", name: "render", input: invented } }] } } };
    }
    return { stopReason: "tool_use", output: { message: { role: "assistant", content: [{ toolUse: { toolUseId: "ok", name: "render", input: known } }] } } };
  });
  const result = await composeWithTransport(client, local);
  assert.equal(validateCatalog(result), true);
  assert.match(JSON.stringify(result), /pay-1/);
  assert.match(JSON.stringify(result), /Record the fare/);
  assert.match(JSON.stringify(seen[2]?.messages), /expected object/);
  assert.equal(JSON.stringify(seen[2]?.messages).includes("DarkModeUI"), false);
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

import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../src/config.js";
import { ModelAdapter } from "../src/model/adapter.js";
import { OpenAICompatibleClient } from "../src/model/openai-compatible.js";
import { ScriptedBedrockClient } from "../src/model/fake-client.js";
import { createProviderRegistry, RegistryClient } from "../src/model/registry.js";
import { SpendMeter } from "../src/model/spend.js";
import type { ConverseRequest, ConverseResponse } from "../src/model/types.js";

const region = "ap-southeast-2";

function writeBase(directory: string, yaml: string): void {
  writeFileSync(path.join(directory, "base.yaml"), yaml);
  const teamDir = path.join(directory, "teams", "payments");
  mkdirSync(teamDir, { recursive: true });
  writeFileSync(path.join(teamDir, "team.yaml"), "team: payments\n");
}

function baseYaml(extra = ""): string {
  return `
version: 1
environment: free-box
bedrock: { region: ap-southeast-2, mode: fake, profile: gday }
agents:
  chief_of_staff:
    framework: google-adk
    model_ladder:
      - { provider: bedrock, name: openai.gpt-oss-20b-1:0, input_per_million: 0.0721, output_per_million: 0.309 }
    step_up_after_failures: 1
    max_tokens: 2048
  engineer:
    framework: openhands
    model_ladder:
      - { provider: bedrock, name: qwen.qwen3-coder-30b-a3b-v1:0, input_per_million: 0.1545, output_per_million: 0.618 }
    step_up_after_failures: 1
    max_tokens: 8192
  tester:
    framework: playwright
    model_ladder:
      - { provider: bedrock, name: openai.gpt-oss-20b-1:0, input_per_million: 0.0721, output_per_million: 0.309 }
    step_up_after_failures: 1
    max_tokens: 2048
memory: { backend: sqlite }
state_machine: { retry_limit: 2 }
github: { webhook_secret: env:TRIO_GITHUB_WEBHOOK_SECRET }
${extra}
`;
}

interface Stub {
  origin: string;
  hits: () => number;
  error: () => Error | undefined;
  close: () => Promise<void>;
}

function startStub(
  onRequest: (req: IncomingMessage, body: string) => { status: number; json: unknown },
): Promise<Stub> {
  let hits = 0;
  let failure: Error | undefined;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      hits += 1;
      try {
        const result = onRequest(req, Buffer.concat(chunks).toString("utf8"));
        res.writeHead(result.status, { "content-type": "application/json" });
        res.end(JSON.stringify(result.json));
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
        res.writeHead(500, { "content-type": "text/plain" });
        res.end(failure.message);
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("stub failed to bind"));
        return;
      }
      resolve({
        origin: `http://127.0.0.1:${address.port}`,
        hits: () => hits,
        error: () => failure,
        close: () =>
          new Promise((done, fail) => {
            server.close((error) => (error ? fail(error) : done()));
          }),
      });
    });
  });
}

function chat(modelId: string, extra: Partial<ConverseRequest> = {}): ConverseRequest {
  return {
    modelId,
    region,
    system: "You are the chief.",
    messages: [{ role: "user", content: [{ text: "ping" }] }],
    tools: [{ name: "write_work_item", description: "Write a spec", inputSchema: { type: "object" } }],
    maxTokens: 16,
    ...extra,
  };
}

function meterFor(client: OpenAICompatibleClient, model: string): SpendMeter {
  return new SpendMeter(client, { [model]: { inputPerMillion: 2, outputPerMillion: 4 } }, 5);
}

test("a plain chat-completions endpoint returns text, tool calls, and metered usage", async () => {
  const stub = await startStub((req, raw) => {
    const body = JSON.parse(raw) as { model: string; max_tokens: number; tools: Array<{ function: { name: string } }> };
    assert.equal(req.url, "/v1/chat/completions");
    assert.equal(req.headers.authorization, "Bearer sk-test");
    assert.equal(body.model, "gpt-test");
    assert.equal(body.max_tokens, 16);
    assert.equal(body.tools[0]?.function.name, "write_work_item");
    return {
      status: 200,
      json: {
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                { id: "call_1", type: "function", function: { name: "write_work_item", arguments: '{"why":"refund"}' } },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
      },
    };
  });
  try {
    const client = new OpenAICompatibleClient({
      id: "openai",
      baseUrl: `${stub.origin}/v1`,
      apiKey: "env:TRIO_PROVIDER_KEY_TEST",
      headers: {},
    });
    process.env.TRIO_PROVIDER_KEY_TEST = "sk-test";
    const meter = meterFor(client, "gpt-test");
    const response = await meter.converse(chat("gpt-test"));
    assert.equal(response.stopReason, "tool_use");
    const tool = response.output.message.content.find((block) => "toolUse" in block);
    assert.ok(tool && "toolUse" in tool);
    assert.equal(tool.toolUse.name, "write_work_item");
    assert.equal(tool.toolUse.input.why, "refund");
    assert.deepEqual(response.usage, { inputTokens: 5, outputTokens: 3 });
    assert.equal(meter.spentUsd(), (5 * 2 + 3 * 4) / 1_000_000);
    assert.equal(stub.error(), undefined);
  } finally {
    delete process.env.TRIO_PROVIDER_KEY_TEST;
    await stub.close();
  }
});

test("a proxy-shaped endpoint keeps a slashed model id and an overridden path", async () => {
  const stub = await startStub((req, raw) => {
    const body = JSON.parse(raw) as { model: string };
    assert.equal(req.url, "/v1/chat/completions");
    assert.equal(body.model, "anthropic/claude-x");
    assert.equal(req.headers.authorization, "Bearer proxy-key");
    return {
      status: 200,
      json: {
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "proxied" } }],
        usage: { prompt_tokens: 2, completion_tokens: 2 },
      },
    };
  });
  try {
    process.env.TRIO_PROVIDER_KEY_TEST = "proxy-key";
    const client = new OpenAICompatibleClient({
      id: "proxy",
      baseUrl: stub.origin,
      apiKey: "env:TRIO_PROVIDER_KEY_TEST",
      headers: {},
      path: "/v1/chat/completions",
    });
    const meter = meterFor(client, "anthropic/claude-x");
    const response = await meter.converse(chat("anthropic/claude-x"));
    assert.equal(response.output.message.content[0] && "text" in response.output.message.content[0] ? response.output.message.content[0].text : "", "proxied");
    assert.equal(meter.spentUsd(), (2 * 2 + 2 * 4) / 1_000_000);
    assert.equal(stub.error(), undefined);
  } finally {
    delete process.env.TRIO_PROVIDER_KEY_TEST;
    await stub.close();
  }
});

test("a header-routed endpoint sends configured headers, and a missing header fails before the request", async () => {
  const stub = await startStub((req) => {
    assert.equal(req.headers["x-portkey-api-key"], "header-secret");
    assert.equal(req.headers["x-portkey-provider"], "anthropic");
    assert.equal(req.headers.authorization, "Bearer route-key");
    return {
      status: 200,
      json: {
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "routed" } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      },
    };
  });
  try {
    const client = new OpenAICompatibleClient({
      id: "routed",
      baseUrl: `${stub.origin}/v1`,
      apiKey: "env:TRIO_PROVIDER_KEY_TEST",
      headers: {
        "x-portkey-api-key": "env:TRIO_PROVIDER_HEADER_TEST",
        "x-portkey-provider": "anthropic",
      },
    });
    delete process.env.TRIO_PROVIDER_HEADER_TEST;
    process.env.TRIO_PROVIDER_KEY_TEST = "route-key";
    await assert.rejects(
      () => client.converse(chat("claude-sonnet")),
      /header x-portkey-api-key reads TRIO_PROVIDER_HEADER_TEST/,
    );
    assert.equal(stub.hits(), 0);

    process.env.TRIO_PROVIDER_HEADER_TEST = "header-secret";
    const meter = meterFor(client, "claude-sonnet");
    const response = await meter.converse(chat("claude-sonnet"));
    assert.equal(response.usage?.inputTokens, 1);
    assert.equal(meter.spentUsd(), (1 * 2 + 1 * 4) / 1_000_000);
    assert.equal(stub.hits(), 1);
    assert.equal(stub.error(), undefined);
  } finally {
    delete process.env.TRIO_PROVIDER_KEY_TEST;
    delete process.env.TRIO_PROVIDER_HEADER_TEST;
    await stub.close();
  }
});

test("a local server that reports eval counts is metered", async () => {
  const stub = await startStub((req, raw) => {
    const body = JSON.parse(raw) as { model: string };
    assert.equal(req.url, "/v1/chat/completions");
    assert.equal(req.headers.authorization, undefined);
    assert.equal(body.model, "llama3.2");
    return {
      status: 200,
      json: {
        model: "llama3.2",
        message: { role: "assistant", content: "local" },
        prompt_eval_count: 9,
        eval_count: 4,
        done: true,
      },
    };
  });
  try {
    const client = new OpenAICompatibleClient({ id: "local", baseUrl: `${stub.origin}/v1`, headers: {} });
    const meter = meterFor(client, "llama3.2");
    const response = await meter.converse(chat("llama3.2"));
    assert.deepEqual(response.usage, { inputTokens: 9, outputTokens: 4 });
    const text = response.output.message.content[0];
    assert.ok(text && "text" in text);
    assert.equal(text.text, "local");
    assert.equal(meter.spentUsd(), (9 * 2 + 4 * 4) / 1_000_000);
    assert.equal(stub.error(), undefined);
  } finally {
    await stub.close();
  }
});

test("a non-success status fails with the status and body", async () => {
  const stub = await startStub(() => ({ status: 401, json: { error: { message: "bad key" } } }));
  try {
    const client = new OpenAICompatibleClient({ id: "openai", baseUrl: `${stub.origin}/v1`, headers: {} });
    await assert.rejects(() => client.converse(chat("gpt-test")), /Provider openai returned 401:.*bad key/);
  } finally {
    await stub.close();
  }
});

test("a 401 that echoes credentials is redacted, including a custom adapter", async () => {
  const apiKey = "sk-live-secret-value";
  const headerSecret = "header-live-secret";
  const stub = await startStub(() => ({
    status: 401,
    json: {
      error: `authorization Bearer ${apiKey} and x-custom-key ${headerSecret}`,
    },
  }));
  const directory = mkdtempSync(path.join(tmpdir(), "trio-redact-"));
  writeFileSync(
    path.join(directory, "leaky.mjs"),
    `export function createProvider() {
      return { async converse() { throw new Error("leaked " + ${JSON.stringify(apiKey)} + " " + ${JSON.stringify(headerSecret)}); } };
    }
`,
  );
  writeBase(
    directory,
    baseYaml(`
providers:
  openai:
    adapter: openai-compatible
    base_url: ${stub.origin}/v1
    api_key: env:TRIO_PROVIDER_KEY_TEST
    headers:
      x-custom-key: env:TRIO_PROVIDER_HEADER_TEST
  leaky:
    adapter: ./leaky.mjs
    api_key: env:TRIO_PROVIDER_KEY_TEST
    headers:
      x-custom-key: env:TRIO_PROVIDER_HEADER_TEST
`),
  );
  process.env.TRIO_PROVIDER_KEY_TEST = apiKey;
  process.env.TRIO_PROVIDER_HEADER_TEST = headerSecret;
  try {
    const config = loadConfig(directory, "payments");
    const registry = await createProviderRegistry(config, {
      configDir: directory,
      bedrock: () => new ScriptedBedrockClient((request) => ok(request.modelId)),
    });
    const client = registry.get("openai");
    assert.ok(client);
    await assert.rejects(() => client.converse(chat("gpt-test")), (error: unknown) => {
      const text = error instanceof Error ? `${error.name}\n${error.message}\n${error.stack ?? ""}` : String(error);
      assert.equal(text.includes(apiKey), false);
      assert.equal(text.includes(headerSecret), false);
      assert.match(text, /\[redacted\]/);
      assert.match(text, /401/);
      return true;
    });
    const leaky = registry.get("leaky");
    assert.ok(leaky);
    await assert.rejects(() => leaky.converse(chat("gpt-test")), (error: unknown) => {
      const text = error instanceof Error ? `${error.name}\n${error.message}\n${error.stack ?? ""}` : String(error);
      assert.equal(text.includes(apiKey), false);
      assert.equal(text.includes(headerSecret), false);
      assert.match(text, /\[redacted\]/);
      return true;
    });
  } finally {
    delete process.env.TRIO_PROVIDER_KEY_TEST;
    delete process.env.TRIO_PROVIDER_HEADER_TEST;
    await stub.close();
  }
});

test("a secret that straddles the status-body cut is redacted before the cut", async () => {
  const apiKey = "sk-straddle-SECRET";
  const leaked = apiKey.slice(0, 10);
  const raw = JSON.stringify({ error: `${"A".repeat(480)}${apiKey}TAIL` });
  const cut = raw.slice(0, 500);
  assert.equal(cut.includes(apiKey), false);
  assert.equal(cut.includes(leaked), true);
  const stub = await startStub(() => ({
    status: 401,
    json: { error: `${"A".repeat(480)}${apiKey}TAIL` },
  }));
  try {
    const client = new OpenAICompatibleClient({
      id: "openai",
      baseUrl: `${stub.origin}/v1`,
      apiKey,
      headers: {},
    });
    await assert.rejects(() => client.converse(chat("gpt-test")), (error: unknown) => {
      const text = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
      assert.equal(text.includes(apiKey), false);
      assert.equal(text.includes(leaked), false);
      assert.match(text, /\[redacted\]/);
      assert.match(text, /401/);
      return true;
    });
  } finally {
    await stub.close();
  }
});

test("uppercase and base64 forms of a secret are redacted", async () => {
  const apiKey = "sk-live-mixed-case";
  const upper = apiKey.toUpperCase();
  const encoded = Buffer.from(apiKey, "utf8").toString("base64");
  const stub = await startStub(() => ({
    status: 401,
    json: { error: `upper ${upper} encoded ${encoded}` },
  }));
  try {
    const client = new OpenAICompatibleClient({
      id: "openai",
      baseUrl: `${stub.origin}/v1`,
      apiKey,
      headers: {},
    });
    await assert.rejects(() => client.converse(chat("gpt-test")), (error: unknown) => {
      const text = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
      assert.equal(text.includes(apiKey), false);
      assert.equal(text.includes(upper), false);
      assert.equal(text.includes(encoded), false);
      assert.match(text, /\[redacted\]/);
      return true;
    });
  } finally {
    await stub.close();
  }
});

test("a custom adapter module is loaded from a path and its usage is metered", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "trio-provider-"));
  writeFileSync(
    path.join(directory, "custom-provider.mjs"),
    `export function createProvider(options) {
      return {
        async converse(request) {
          return {
            stopReason: "end_turn",
            output: { message: { role: "assistant", content: [{ text: options.id + ":" + request.modelId }] } },
            usage: { inputTokens: 10, outputTokens: 20 },
          };
        },
      };
    }
`,
  );
  writeBase(
    directory,
    baseYaml(`
providers:
  extra:
    adapter: ./custom-provider.mjs
`).replace(
      "- { provider: bedrock, name: qwen.qwen3-coder-30b-a3b-v1:0, input_per_million: 0.1545, output_per_million: 0.618 }",
      "- { provider: extra, name: local-model, max_tokens: 32, input_per_million: 100000, output_per_million: 100000 }",
    ),
  );
  const config = loadConfig(directory, "payments");
  assert.equal(config.providers.extra?.adapter, "./custom-provider.mjs");
  assert.equal(config.prices["local-model"]?.inputPerMillion, 100_000);
  const registry = await createProviderRegistry(config, {
    configDir: directory,
    bedrock: () => new ScriptedBedrockClient((request) => ok(request.modelId)),
  });
  const extra = registry.get("extra");
  assert.ok(extra);
  const meter = new SpendMeter(new RegistryClient(async () => registry), config.prices, 5);
  const adapter = new ModelAdapter(
    meter,
    {
      framework: "test",
      modelLadder: [{ provider: "extra", name: "local-model", maxTokens: 32 }],
      stepUpAfterFailures: 1,
      maxTokens: 8,
    },
    region,
  );
  const response = await adapter.converse({ messages: [{ role: "user", content: [{ text: "ping" }] }] });
  const text = response.output.message.content[0];
  assert.ok(text && "text" in text);
  assert.equal(text.text, "extra:local-model");
  assert.equal(meter.spentUsd(), 3);
  await assert.rejects(
    () => adapter.converse({ messages: [{ role: "user", content: [{ text: "again" }] }] }),
    /Spend cap exceeded/,
  );

  const bedrock = registry.get("bedrock");
  assert.ok(bedrock);
  const bedrockMeter = new SpendMeter(bedrock, config.prices, 5);
  bedrockMeter.setWorkItem("silent-item");
  await assert.rejects(
    () =>
      bedrockMeter.converse({
        modelId: "openai.gpt-oss-20b-1:0",
        provider: "bedrock",
        region,
        messages: [{ role: "user", content: [{ text: "ping" }] }],
      }),
    /no usage block/,
  );
  const silentRows = bedrockMeter.attemptsFor("silent-item");
  assert.equal(silentRows.length, 1);
  assert.equal(silentRows[0]?.provider, "bedrock");
  assert.equal(silentRows[0]?.outcome, "failed");
  assert.equal(silentRows[0]?.costUsd, 0);
  assert.equal(silentRows[0]?.inputTokens, undefined);
  const priced = new ScriptedBedrockClient(
    (): ConverseResponse => ({
      stopReason: "end_turn",
      output: { message: { role: "assistant", content: [{ text: "ok" }] } },
      usage: { inputTokens: 1_000_000, outputTokens: 0 },
    }),
  );
  const pricedMeter = new SpendMeter(priced, { "openai.gpt-oss-20b-1:0": { inputPerMillion: 0.0721, outputPerMillion: 0.309 } }, 5);
  await pricedMeter.converse({
    modelId: "openai.gpt-oss-20b-1:0",
    provider: "bedrock",
    region,
    messages: [{ role: "user", content: [{ text: "ping" }] }],
  });
  assert.equal(pricedMeter.spentUsd(), 0.0721);
});

function ok(modelId: string): ConverseResponse {
  return { stopReason: "end_turn", output: { message: { role: "assistant", content: [{ text: modelId }] } } };
}

test("configuration accepts a user-supplied endpoint and does not depend on a gateway package", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "trio-provider-config-"));
  writeBase(
    directory,
    baseYaml(`
providers:
  routed:
    adapter: openai-compatible
    base_url: https://api.portkey.ai/v1
    api_key: env:TRIO_ROUTE_API_KEY
    headers:
      x-portkey-api-key: env:TRIO_ROUTE_API_KEY
      x-portkey-provider: anthropic
  proxy:
    adapter: openai-compatible
    base_url: http://127.0.0.1:4000
    api_key: env:TRIO_PROXY_API_KEY
    path: /v1/chat/completions
`).replace(
      "- { provider: bedrock, name: qwen.qwen3-coder-30b-a3b-v1:0, input_per_million: 0.1545, output_per_million: 0.618 }",
      "- { provider: routed, name: claude-sonnet, input_per_million: 3, output_per_million: 15 }",
    ),
  );
  const config = loadConfig(directory, "payments");
  assert.equal(config.providers.routed?.baseUrl, "https://api.portkey.ai/v1");
  assert.equal(config.providers.routed?.headers["x-portkey-api-key"], "env:TRIO_ROUTE_API_KEY");
  assert.equal(config.providers.proxy?.path, "/v1/chat/completions");
  assert.equal(config.agents.engineer.modelLadder[0]?.provider, "routed");
  assert.equal(config.prices["claude-sonnet"]?.outputPerMillion, 15);

  const spike = JSON.parse(readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const root = JSON.parse(readFileSync(fileURLToPath(new URL("../../../../package.json", import.meta.url)), "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const names = [
    ...Object.keys(spike.dependencies ?? {}),
    ...Object.keys(spike.devDependencies ?? {}),
    ...Object.keys(root.dependencies ?? {}),
    ...Object.keys(root.devDependencies ?? {}),
  ];
  for (const banned of ["litellm", "portkey-ai"]) {
    assert.equal(names.includes(banned), false, banned);
  }

  writeBase(
    directory,
    baseYaml().replace(
      "- { provider: bedrock, name: qwen.qwen3-coder-30b-a3b-v1:0, input_per_million: 0.1545, output_per_million: 0.618 }",
      "- { provider: missing, name: nope }",
    ),
  );
  assert.throws(() => loadConfig(directory, "payments"), (error: unknown) => {
    const message = error instanceof Error ? error.message : "";
    return message.includes("Unknown provider") && !message.includes("missing");
  });

  writeBase(
    directory,
    baseYaml(`
providers:
  openai-compatible:
    adapter: openai-compatible
`),
  );
  assert.throws(() => loadConfig(directory, "payments"), /needs base_url/);
});

test("a credential header requires an env reference and the error hides the value", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "trio-provider-header-"));
  const secret = "qa15literalheadersecret";
  writeBase(
    directory,
    baseYaml(`
providers:
  routed:
    adapter: openai-compatible
    base_url: https://example.test/v1
    headers:
      x-api-key: ${secret}
`),
  );
  assert.throws(
    () => loadConfig(directory, "payments"),
    (error: unknown) => {
      const text = error instanceof Error ? error.message : String(error);
      assert.equal(text.includes(secret), false);
      assert.match(text, /headers\.x-api-key must be an env:NAME reference/);
      return true;
    },
  );
  writeBase(
    directory,
    baseYaml(`
providers:
  routed:
    adapter: openai-compatible
    base_url: https://example.test/v1
    headers:
      x-route: ${secret}
`),
  );
  assert.throws(() => loadConfig(directory, "payments"), (error: unknown) => {
    const text = error instanceof Error ? error.message : String(error);
    assert.equal(text.includes(secret), false);
    assert.match(text, /headers\.x-route must be an env:NAME reference/);
    return true;
  });
  writeBase(
    directory,
    baseYaml(`
providers:
  routed:
    adapter: openai-compatible
    base_url: https://example.test/v1
    api_key: env:TRIO_ROUTE_API_KEY
    headers:
      x-api-key: env:TRIO_ROUTE_API_KEY
      x-portkey-provider: anthropic
`),
  );
  const config = loadConfig(directory, "payments");
  assert.equal(config.providers.routed?.headers["x-api-key"], "env:TRIO_ROUTE_API_KEY");
  assert.equal(config.providers.routed?.headers["x-portkey-provider"], "anthropic");
});

test("a provider module without createProvider fails clearly", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "trio-provider-bad-"));
  writeFileSync(path.join(directory, "empty.mjs"), "export const nope = 1;\n");
  writeBase(
    directory,
    baseYaml(`
providers:
  extra:
    adapter: ./empty.mjs
`),
  );
  const config = loadConfig(directory, "payments");
  await assert.rejects(
    () => createProviderRegistry(config, { configDir: directory, bedrock: () => new ScriptedBedrockClient(() => ok("x")) }),
    /must export createProvider/,
  );
});

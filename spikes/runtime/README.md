# Runtime spike

Local proof of the agent-runtime unknowns in `specs/platform/2026-12-16-prototype-design.md`. This folder is the whole change. The platform skeleton, lint, gate, and shared configuration stay with the other pull request.

```bash
cd spikes/runtime
npm test
```

No AWS credentials, network calls to Bedrock, or paid services. The gate workflow runs `npm test` in this folder on Node 22. Local runs of these tests used Node 22.24.0. `node:sqlite` prints an experimental warning; that is Node itself.

Claims below are proven only where a test in this folder shows them.

## What was proven

| Unknown | Result |
| --- | --- |
| Chief of staff on Google ADK, TypeScript, handing work to an engineer and a tester over A2A, driving the 11-state machine with retry limit 2 | Proven. TypeScript `@google/adk` 2.6.0 exposes the chief with `toA2a` and calls the other two with `RemoteA2AAgent`. Python was not needed. |
| Event-driven wake-up from chat, a schedule tick, or a signed GitHub webhook, with no polling | Proven. One `setTimeout` until the next due time. Unsigned webhooks are rejected. Duplicate delivery ids are no-ops. |
| Bedrock Converse adapter in `ap-southeast-2`, per-agent model ladder, step up only after a failed check | Proven against a fake client and a recorded Converse response. A provider outage retries from `model_retry`, then the next rung or the agent's fallback, and does not move the saved rung. `bedrock.mode: aws` builds the real SDK client with `fromIni({ profile })` and is not called in tests. |
| Per-team memory | SQLite in the platform runtime. Team A cannot read or forget team B, including after the file is reopened. |
| Engineer and tester contracts | Proven with local A2A stubs. Engineer: task in, branch and pull request out. Tester: commit in, verdict and evidence out. |

## Language

TypeScript. `@google/adk` 2.6.0 (Apache-2.0) ships `LlmAgent`, `FunctionTool`, `toA2a`, and `RemoteA2AAgent`, and it depends on `@a2a-js/sdk` 0.3.x. The Python ADK was not required. Pin the 0.3 protocol: agent cards use `protocolVersion: "0.3.0"` and `/.well-known/agent-card.json`. That is not the 1.x SDK.

## Memory

Memory is SQLite (`node:sqlite`), scoped by team. The three calls are:

- `remember(team, text)` writes a fact for that team only
- `recall(team, query)` reads only that team's rows
- `forget(team, id)` deletes only when the row's team matches

The team comes from the caller, never from a tool argument. The SQL predicate is `WHERE team = ?`.

## Models

`config/base.yaml` sets `bedrock.mode: fake` and `bedrock.profile: gday`. `fake` uses the scripted or recorded client and does not call the network. `aws`, or `TRIO_BEDROCK_MODE=aws`, uses the provider registry. A ladder rung names a `provider`. Built-ins are `bedrock` and `openai-compatible`. A third adapter is a module path under `providers.<name>.adapter` that exports `createProvider` and returns `{ converse }`. That needs no change in this runtime. trio does not depend on, bundle, or require a gateway. Set `base_url` if you want to point at one.

`bedrock` constructs `@aws-sdk/client-bedrock-runtime` `ConverseCommand` in `ap-southeast-2` with tools in `toolConfig` and the rung's `max_tokens`. `openai-compatible` is plain `fetch` to `base_url` plus an optional `path` (default `/chat/completions`). `api_key` is an `env:NAME` reference. A header that carries a credential is an `env:NAME` reference too. A routing header may be a literal. Both are resolved when the call is made. A missing variable fails before the request. The model id is sent unchanged, so a proxy name such as `anthropic/claude-x` works. Token usage from `usage` or from `prompt_eval_count` / `eval_count` is priced with the rung's per-million rates and counted against `bedrock.spend_cap_usd`.

The checked-in ladder is Bedrock, cheapest first: `openai.gpt-oss-20b-1:0`, then `qwen.qwen3-coder-30b-a3b-v1:0`, then `openai.gpt-oss-120b-1:0`. That is the ladder approved with the platform configuration. The Sydney list also includes `qwen.qwen3-coder-480b-a35b-v1:0`. It is not the default. A rung belongs to one work item and one agent, and a new item starts at rung 0. A gate failure or a tester failure steps the engineer. A pass does not.

A model transport failure retries three times with growing waits (100ms, then 200ms) and does not change the rung. The work item is marked stalled in its current state.

### Provider configuration

| Provider | Adapter | What you set |
| --- | --- | --- |
| Bedrock | `bedrock` | model id, `max_tokens`, prices |
| OpenAI | `openai-compatible` | `base_url`, `api_key` |
| Ollama | `openai-compatible` | `base_url` only |
| LiteLLM proxy | `openai-compatible` | `base_url`, `path`, `api_key`, model id unchanged |
| Portkey | `openai-compatible` | `base_url`, `headers` whose values are env refs |

Bedrock, the checked-in default:

```yaml
agents:
  engineer:
    model_ladder:
      - provider: bedrock
        name: openai.gpt-oss-20b-1:0
        max_tokens: 8192
        input_per_million: 0.0721
        output_per_million: 0.309
```

OpenAI:

```yaml
providers:
  openai:
    adapter: openai-compatible
    base_url: https://api.openai.com/v1
    api_key: env:TRIO_OPENAI_API_KEY
agents:
  engineer:
    model_ladder:
      - provider: openai
        name: gpt-4o-mini
        max_tokens: 2048
        input_per_million: 0.15
        output_per_million: 0.60
```

Ollama:

```yaml
providers:
  ollama:
    adapter: openai-compatible
    base_url: http://127.0.0.1:11434/v1
agents:
  engineer:
    model_ladder:
      - provider: ollama
        name: llama3.2
        max_tokens: 2048
        input_per_million: 0
        output_per_million: 0
```

LiteLLM proxy:

```yaml
providers:
  litellm:
    adapter: openai-compatible
    base_url: http://127.0.0.1:4000
    api_key: env:TRIO_LITELLM_API_KEY
    path: /v1/chat/completions
agents:
  engineer:
    model_ladder:
      - provider: litellm
        name: anthropic/claude-sonnet-4
        max_tokens: 4096
        input_per_million: 3
        output_per_million: 15
```

Portkey:

```yaml
providers:
  portkey:
    adapter: openai-compatible
    base_url: https://api.portkey.ai/v1
    api_key: env:TRIO_PORTKEY_API_KEY
    headers:
      x-portkey-api-key: env:TRIO_PORTKEY_API_KEY
      x-portkey-provider: anthropic
agents:
  engineer:
    model_ladder:
      - provider: portkey
        name: claude-sonnet-4
        max_tokens: 4096
        input_per_million: 3
        output_per_million: 15
```

A module you own, with no core change:

```yaml
providers:
  mine:
    adapter: ./my-provider.mjs
```

```js
export function createProvider(options) {
  return { async converse(request) { /* text and usage */ } };
}
```

`options` carries `id`, `baseUrl`, `apiKey`, `headers`, `path`, and `region`. `apiKey` and header values may still be `env:NAME` references.

## What is stubbed

The engineer and tester are Express A2A servers on `127.0.0.1`. The engineer returns `work/<team>/<identifier>` and a pull request URL. The tester returns a verdict and writes an evidence file. The OpenHands launch and the tester command are built here. Tests do not start those binaries.

The chief's model is scripted: the first turn calls `write_work_item`, the next turn ends. Live tool-calling quality of the Sydney models is still unknown.

## Licenses

All libraries are open source: `@google/adk` and `@a2a-js/sdk` and the AWS SDK (Apache-2.0), `@modelcontextprotocol/sdk` (MIT), `@opentelemetry/api`, `@opentelemetry/sdk-trace` and `@opentelemetry/exporter-trace-otlp-http` (Apache-2.0), Express and `@types/express` (MIT), `yaml` (ISC), `zod` and TypeScript (MIT / Apache-2.0). Amazon Bedrock is the hosted service named in the spec and is not called here. Node's SQLite is part of Node. Traces are not exported unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set.

## Layout

- `src/state-machine.ts` — 11 states, 24 moves, retry limit 2
- `src/chief/runtime.ts` — the only wake entry, then the state machine and A2A handoffs
- `src/model/` — ladder, fake client, recorded client, AWS client
- `src/memory.ts` — team-keyed SQLite
- `src/a2a/stub-server.ts` — engineer and tester contracts
- `config/` — spike copy of the runtime settings, not the platform gate

import type { ProviderConfig } from "../config.js";
import { envValue, writeAt } from "../scheduler.js";
import { redactText } from "./redact.js";
import type { ConverseBlock, ConverseRequest, ConverseResponse, ConverseTool, ConverseToolResult, ConverseToolUse } from "./types.js";


export interface FetchLike {
  (url: string, init: { method: string; headers: Record<string, string>; body: string }): Promise<{
    ok: boolean;
    status: number;
    text(): Promise<string>;
  }>;
}

export interface OpenAICompatibleOptions {
  id: string;
  baseUrl: string;
  apiKey?: string;
  headers: Record<string, string>;
  path?: string;
  fetchImpl?: FetchLike;
}

/**
 * Resolves `env:NAME` at call time. A missing variable fails before the request.
 */
export function resolveEnvReference(label: string, value: string): string {
  if (!value.startsWith("env:")) return value;
  const name = value.slice("env:".length);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`Fix: ${label} has an invalid environment reference`);
  }
  const got = envValue(name);
  if (got === undefined) {
    throw new Error(`Fix: ${label} reads ${name} from the environment, and that variable is not set.`);
  }
  return got;
}

function joinUrl(baseUrl: string, requestPath: string): string {
  const base = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
  const suffix = requestPath.startsWith("/") ? requestPath : `/${requestPath}`;
  return `${base}${suffix}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

/**
 * Chat Completions usage, plus the eval-count fields a local server returns
 * when it does not fill `usage`.
 */
export function usageFromPayload(payload: Record<string, unknown>): { inputTokens: number; outputTokens: number } | undefined {
  const usage = isRecord(payload.usage) ? payload.usage : undefined;
  const input = firstNumber(usage?.prompt_tokens, usage?.input_tokens, payload.prompt_eval_count);
  const output = firstNumber(usage?.completion_tokens, usage?.output_tokens, payload.eval_count);
  if (input === undefined && output === undefined) return undefined;
  return { inputTokens: input ?? 0, outputTokens: output ?? 0 };
}

function toolsToWire(tools: ConverseTool[] | undefined): unknown[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((tool) => ({
    type: "function",
    function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
  }));
}

function messagesToWire(request: ConverseRequest): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = [];
  if (request.system) messages.push({ role: "system", content: request.system });
  for (const message of request.messages) {
    const text = message.content
      .filter((block): block is { text: string } => "text" in block)
      .map((block) => block.text)
      .join("");
    const toolUses = message.content.filter((block): block is { toolUse: ConverseToolUse } => "toolUse" in block);
    const toolResults = message.content.filter((block): block is { toolResult: ConverseToolResult } => "toolResult" in block);
    if (toolUses.length > 0) {
      messages.push({
        role: "assistant",
        content: text === "" ? null : text,
        tool_calls: toolUses.map((block) => ({
          id: block.toolUse.toolUseId,
          type: "function",
          function: { name: block.toolUse.name, arguments: JSON.stringify(block.toolUse.input) },
        })),
      });
    }
    for (const block of toolResults) {
      messages.push({
        role: "tool",
        tool_call_id: block.toolResult.toolUseId,
        content: block.toolResult.content.map((part) => part.text).join(""),
      });
    }
    if (toolUses.length === 0 && toolResults.length === 0) {
      messages.push({ role: message.role, content: text });
    }
  }
  return messages;
}

function parseArguments(value: unknown): Record<string, unknown> {
  if (typeof value !== "string" || value === "") return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function messageFromPayload(id: string, payload: Record<string, unknown>): { content: ConverseBlock[]; stopReason: string } {
  const choices = payload.choices;
  if (Array.isArray(choices) && choices.length > 0 && isRecord(choices[0])) {
    const choice = choices[0];
    const message = isRecord(choice.message) ? choice.message : {};
    const content: ConverseBlock[] = [];
    if (typeof message.content === "string" && message.content !== "") content.push({ text: message.content });
    if (Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        if (!isRecord(call)) continue;
        const fn = isRecord(call.function) ? call.function : {};
        content.push({
          toolUse: {
            toolUseId: typeof call.id === "string" ? call.id : "",
            name: typeof fn.name === "string" ? fn.name : "",
            input: parseArguments(fn.arguments),
          },
        });
      }
    }
    const finish = choice.finish_reason;
    const stopReason = finish === "tool_calls" ? "tool_use" : finish === "length" ? "max_tokens" : "end_turn";
    if (content.length === 0) content.push({ text: "" });
    return { content, stopReason };
  }
  if (isRecord(payload.message) && typeof payload.message.content === "string") {
    return { content: [{ text: payload.message.content }], stopReason: "end_turn" };
  }
  throw new Error(`Provider ${id} returned no message`);
}

/**
 * Chat Completions over plain fetch. The model id is sent unchanged.
 * `base_url`, an optional path, an api key, and extra headers come from config.
 * This client does not import or require any gateway.
 */
export class OpenAICompatibleClient {
  constructor(private readonly options: OpenAICompatibleOptions) {}

  static fromConfig(id: string, config: ProviderConfig, fetchImpl?: FetchLike): OpenAICompatibleClient {
    if (!config.baseUrl) throw new Error(`Provider ${id} uses openai-compatible and needs base_url`);
    return new OpenAICompatibleClient({
      id,
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
      headers: config.headers,
      path: config.path,
      fetchImpl,
    });
  }

  async converse(request: ConverseRequest): Promise<ConverseResponse> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    const secrets: string[] = [];
    if (this.options.apiKey !== undefined) {
      const apiKey = resolveEnvReference(`provider ${this.options.id} api_key`, this.options.apiKey);
      secrets.push(apiKey);
      headers.authorization = `Bearer ${apiKey}`;
    }
    for (const [name, value] of Object.entries(this.options.headers)) {
      const resolved = resolveEnvReference(`header ${name}`, value);
      if (value.startsWith("env:")) secrets.push(resolved);
      writeAt(headers, name, resolved);
    }
    const url = joinUrl(this.options.baseUrl, this.options.path ?? "/chat/completions");
    const body: Record<string, unknown> = {
      model: request.modelId,
      messages: messagesToWire(request),
    };
    if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens;
    const tools = toolsToWire(request.tools);
    if (tools) body.tools = tools;
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const response = await fetchImpl(url, { method: "POST", body: JSON.stringify(body), headers });
    const text = await response.text();
    if (!response.ok) {
      const body = redactText(text, secrets).slice(0, 500);
      throw new Error(`Provider ${this.options.id} returned ${response.status}: ${body}`);
    }
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error(`Provider ${this.options.id} returned a body that is not JSON`);
    }
    if (!isRecord(payload)) throw new Error(`Provider ${this.options.id} returned a body that is not JSON`);
    const message = messageFromPayload(this.options.id, payload);
    return {
      stopReason: message.stopReason,
      output: { message: { role: "assistant", content: message.content } },
      usage: usageFromPayload(payload),
    };
  }
}

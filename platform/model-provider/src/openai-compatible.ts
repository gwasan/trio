import { COST_CAP_MESSAGE, costCapReached } from "./cost-budget.ts";
import { openAiReplyText } from "./reply.ts";

import type {
  ConversationMessage,
  ModelCompletion,
  ModelProvider,
  ModelRequest,
  OpenAiCompatibleSettings,
  ToolCall,
  ToolConversationRequest,
  ToolConversationResponse,
} from "./types.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function completionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (trimmed.endsWith("/chat/completions")) return trimmed;
  if (trimmed.endsWith("/v1")) return `${trimmed}/chat/completions`;
  return `${trimmed}/v1/chat/completions`;
}


function openAiMessages(messages: readonly ConversationMessage[], system: string | undefined): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  if (system !== undefined && system.trim() !== "") out.push({ role: "system", content: system });
  for (const message of messages) {
    if (message.role === "assistant") {
      const calls = message.toolCalls ?? [];
      const text = message.text ?? "";
      const entry: Record<string, unknown> = { role: "assistant", content: text === "" && calls.length > 0 ? null : text };
      if (calls.length > 0) {
        entry.tool_calls = calls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.input) },
        }));
      }
      out.push(entry);
      continue;
    }
    for (const result of message.toolResults ?? []) {
      out.push({ role: "tool", tool_call_id: result.toolCallId, content: result.content });
    }
    const text = message.text ?? "";
    if (text !== "" || (message.toolResults ?? []).length === 0) out.push({ role: "user", content: text });
  }
  return out;
}

function parseArguments(raw: unknown): Record<string, unknown> {
  if (isRecord(raw)) return raw;
  if (typeof raw !== "string" || raw.trim() === "") return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function openAiToolCalls(parsed: unknown): ToolCall[] {
  if (!isRecord(parsed) || !Array.isArray(parsed.choices) || parsed.choices.length === 0) return [];
  const first = parsed.choices[0];
  if (!isRecord(first) || !isRecord(first.message) || !Array.isArray(first.message.tool_calls)) return [];
  const calls: ToolCall[] = [];
  for (const item of first.message.tool_calls) {
    if (!isRecord(item)) continue;
    const fn = isRecord(item.function) ? item.function : undefined;
    const name = fn !== undefined && typeof fn.name === "string" ? fn.name : "";
    if (name === "") continue;
    const id = typeof item.id === "string" && item.id !== "" ? item.id : `call_${calls.length + 1}`;
    calls.push({ id, name, input: parseArguments(fn?.arguments) });
  }
  return calls;
}

export function createOpenAiCompatibleProvider(settings: OpenAiCompatibleSettings): ModelProvider {
  if (!/^https?:\/\//.test(settings.baseUrl) || settings.baseUrl.includes("@") || /\s/.test(settings.baseUrl)) {
    throw new Error("Fix: the OpenAI-compatible base URL must be an http or https URL without credentials.");
  }
  if (!/^\S{1,256}$/.test(settings.modelId)) {
    throw new Error("Fix: set an OpenAI-compatible model id.");
  }
  if (settings.apiKey.trim() === "") {
    throw new Error("Fix: set the OpenAI-compatible API key from Parameter Store or the environment.");
  }
  const url = completionsUrl(settings.baseUrl);
  const fetchImpl = settings.fetchImpl ?? fetch;
  const completeDetailed = async (request: ModelRequest): Promise<ModelCompletion> => {
    if (costCapReached()) throw new Error(COST_CAP_MESSAGE);
    const message = request.message.trim();
    if (message === "") throw new Error("Fix: the message must be a short non-empty string.");
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${settings.apiKey}`,
      },
      body: JSON.stringify({
        model: settings.modelId,
        messages: [{ role: "user", content: message }],
        max_tokens: request.maxTokens ?? 512,
        temperature: 0,
      }),
      signal: AbortSignal.timeout(request.timeoutMs ?? 30_000),
    });
    const raw = await response.text();
    if (!response.ok) {
      throw new Error(`Fix: the OpenAI-compatible gateway returned ${response.status}.`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      throw new Error("Fix: the OpenAI-compatible gateway returned a response that was not JSON.");
    }
    const text = openAiReplyText(parsed);
    if (text === "") throw new Error("Fix: the OpenAI-compatible gateway returned no text.");
    const first = isRecord(parsed) && Array.isArray(parsed.choices) ? parsed.choices[0] : undefined;
    const stopReason = isRecord(first) && typeof first.finish_reason === "string" ? first.finish_reason : "";
    return stopReason === "" ? { text } : { text, stopReason };
  };
  const converseWithTools = async (request: ToolConversationRequest): Promise<ToolConversationResponse> => {
    if (costCapReached()) throw new Error(COST_CAP_MESSAGE);
    if (request.messages.length === 0) throw new Error("Fix: the conversation must contain at least one message.");
    const body: Record<string, unknown> = {
      model: settings.modelId,
      messages: openAiMessages(request.messages, request.system),
      max_tokens: request.maxTokens ?? 512,
      temperature: 0,
    };
    if (request.tools !== undefined && request.tools.length > 0) {
      body.tools = request.tools.map((tool) => ({
        type: "function",
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      }));
    }
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${settings.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(request.timeoutMs ?? 30_000),
    });
    const raw = await response.text();
    if (!response.ok) {
      throw new Error(`Fix: the OpenAI-compatible gateway returned ${response.status}.`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      throw new Error("Fix: the OpenAI-compatible gateway returned a response that was not JSON.");
    }
    const toolCalls = openAiToolCalls(parsed);
    const text = openAiReplyText(parsed);
    const first = isRecord(parsed) && Array.isArray(parsed.choices) ? parsed.choices[0] : undefined;
    const stopReason = isRecord(first) && typeof first.finish_reason === "string" ? first.finish_reason : "";
    if (text === "" && toolCalls.length === 0) {
      throw new Error("Fix: the OpenAI-compatible gateway returned no text.");
    }
    return { text, toolCalls, stopReason };
  };
  return {
    id: "openai-compatible",
    modelId: settings.modelId,
    completeDetailed,
    converseTools: converseWithTools,
    async complete(request: ModelRequest): Promise<string> {
      return (await completeDetailed(request)).text;
    },
  };
}

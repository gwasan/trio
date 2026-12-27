import { openAiReplyText } from "./reply.ts";

import type { ModelCompletion, ModelProvider, ModelRequest, OpenAiCompatibleSettings } from "./types.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function completionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (trimmed.endsWith("/chat/completions")) return trimmed;
  if (trimmed.endsWith("/v1")) return `${trimmed}/chat/completions`;
  return `${trimmed}/v1/chat/completions`;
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
  return {
    id: "openai-compatible",
    modelId: settings.modelId,
    completeDetailed,
    async complete(request: ModelRequest): Promise<string> {
      return (await completeDetailed(request)).text;
    },
  };
}

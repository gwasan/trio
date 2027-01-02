import { COST_CAP_MESSAGE, costCapReached } from "./cost-budget.ts";
import { bedrockToolUseName, converseDetailed, converseTools, credentialsFromDefaultChain } from "../../../template/app/deploy/bedrock.mjs";

import type {
  BedrockSettings,
  ModelCompletion,
  ModelProvider,
  ModelRequest,
  ToolConversationRequest,
  ToolConversationResponse,
} from "./types.ts";

const GPT_OSS_MAX_TOKENS = 9500;
const NOVA_MAX_TOKENS = 5000;

export function capBedrockMaxTokens(modelId: string, requested: number | undefined): number | undefined {
  if (requested === undefined) return undefined;
  const id = modelId.toLowerCase();
  if (id.includes("openai.gpt-oss")) return Math.min(requested, GPT_OSS_MAX_TOKENS);
  if (id.includes("amazon.nova")) return Math.min(requested, NOVA_MAX_TOKENS);
  return requested;
}

export function bedrockTokenLimitFromError(message: string): number | undefined {
  const patterns = [
    /model limit of (\d+)/i,
    /<=\s*(\d+)/,
    /less than or equal to (\d+)/i,
    /at most (\d+)/i,
    /maximum of (\d+)/i,
    /lower than (\d+)/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(message);
    if (match?.[1] !== undefined) {
      const limit = Number(match[1]);
      if (Number.isInteger(limit) && limit > 0) return limit;
    }
  }
  return undefined;
}

function isTokenLimitRejection(message: string): boolean {
  return /maximum tokens|max(?:imum)?\s*tokens|token limit|model limit/i.test(message) && bedrockTokenLimitFromError(message) !== undefined;
}

export function createBedrockProvider(settings: BedrockSettings): ModelProvider {
  if (!/^[a-z]{2}-[a-z]+-[0-9]$/.test(settings.region)) {
    throw new Error("Fix: Bedrock region must look like ap-southeast-2.");
  }
  if (!/^\S{1,256}$/.test(settings.modelId)) {
    throw new Error("Fix: set a Bedrock model id.");
  }
  const completeDetailed = async (request: ModelRequest): Promise<ModelCompletion> => {
    const message = request.message.trim();
    if (message === "") throw new Error("Fix: the message must be a short non-empty string.");
    const fetchImpl = settings.fetchImpl ?? fetch;
    const credentials = settings.credentials ?? (await credentialsFromDefaultChain(fetchImpl));
    const send = async (maxTokens: number | undefined): Promise<ModelCompletion> => {
    if (costCapReached()) throw new Error(COST_CAP_MESSAGE);
      const completion = (await converseDetailed({
        region: settings.region,
        modelId: settings.modelId,
        message,
        credentials,
        fetchImpl,
        now: settings.now ?? new Date(),
        ...(maxTokens === undefined ? {} : { maxTokens }),
        ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
      })) as { text: string; stopReason: string };
      return completion.stopReason === ""
        ? { text: completion.text }
        : { text: completion.text, stopReason: completion.stopReason };
    };
    const capped = capBedrockMaxTokens(settings.modelId, request.maxTokens);
    try {
      return await send(capped);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "";
      const limit = isTokenLimitRejection(detail) ? bedrockTokenLimitFromError(detail) : undefined;
      const sent = capped ?? 512;
      if (limit === undefined || limit >= sent) throw error;
      return await send(Math.min(sent, limit));
    }
  };
  const converseWithTools = async (request: ToolConversationRequest): Promise<ToolConversationResponse> => {
    if (request.messages.length === 0) throw new Error("Fix: the conversation must contain at least one message.");
    const fetchImpl = settings.fetchImpl ?? fetch;
    const credentials = settings.credentials ?? (await credentialsFromDefaultChain(fetchImpl));
    const send = async (maxTokens: number | undefined): Promise<ToolConversationResponse> => {
    if (costCapReached()) throw new Error(COST_CAP_MESSAGE);
      const completion = (await converseTools({
        region: settings.region,
        modelId: settings.modelId,
        messages: request.messages.map((message) => {
          if (message.role !== "assistant" || message.toolCalls === undefined) return message;
          return {
            ...message,
            toolCalls: message.toolCalls.map((call) => ({ ...call, name: bedrockToolUseName(call.name) })),
          };
        }),
        ...(request.system === undefined ? {} : { system: request.system }),
        ...(request.tools === undefined ? {} : { tools: request.tools }),
        credentials,
        fetchImpl,
        now: settings.now ?? new Date(),
        ...(maxTokens === undefined ? {} : { maxTokens }),
        ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
      })) as ToolConversationResponse;
      return {
        text: completion.text,
        toolCalls: completion.toolCalls,
        stopReason: completion.stopReason,
      };
    };
    const capped = capBedrockMaxTokens(settings.modelId, request.maxTokens);
    try {
      return await send(capped);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "";
      const limit = isTokenLimitRejection(detail) ? bedrockTokenLimitFromError(detail) : undefined;
      const sent = capped ?? 512;
      if (limit === undefined || limit >= sent) throw error;
      return await send(Math.min(sent, limit));
    }
  };
  return {
    id: "bedrock",
    modelId: settings.modelId,
    completeDetailed,
    converseTools: converseWithTools,
    async complete(request: ModelRequest): Promise<string> {
      return (await completeDetailed(request)).text;
    },
  };
}

export { createBedrockProvider } from "./bedrock.ts";
export { createOpenAiCompatibleProvider } from "./openai-compatible.ts";
export { openAiReplyText, visibleReplyText } from "./reply.ts";
export type {
  BedrockSettings,
  ConversationMessage,
  ModelCompletion,
  ModelProvider,
  ModelProviderId,
  ModelRequest,
  OpenAiCompatibleSettings,
  ToolCall,
  ToolConversationRequest,
  ToolConversationResponse,
  ToolDefinition,
  ToolResult,
} from "./types.ts";

import { createBedrockProvider } from "./bedrock.ts";
import { createOpenAiCompatibleProvider } from "./openai-compatible.ts";
import type { BedrockSettings, ModelProvider, OpenAiCompatibleSettings } from "./types.ts";

export function createModelProvider(
  selection:
    | { readonly provider: "bedrock"; readonly settings: BedrockSettings }
    | { readonly provider: "openai-compatible"; readonly settings: OpenAiCompatibleSettings },
): ModelProvider {
  if (selection.provider === "bedrock") return createBedrockProvider(selection.settings);
  return createOpenAiCompatibleProvider(selection.settings);
}

export type ModelProviderId = "bedrock" | "openai-compatible";

export type ModelRequest = {
  readonly message: string;
  readonly maxTokens?: number;
  readonly timeoutMs?: number;
};

export type ModelCompletion = {
  readonly text: string;
  readonly stopReason?: string;
};

export type ToolDefinition = {
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
};

export type ToolCall = {
  readonly id: string;
  readonly name: string;
  readonly input: Readonly<Record<string, unknown>>;
};

export type ToolResult = {
  readonly toolCallId: string;
  readonly content: string;
  readonly isError?: boolean;
};

export type ConversationMessage =
  | {
      readonly role: "user";
      readonly text?: string;
      readonly toolResults?: readonly ToolResult[];
    }
  | {
      readonly role: "assistant";
      readonly text?: string;
      readonly toolCalls?: readonly ToolCall[];
    };

export type ToolConversationRequest = {
  readonly messages: readonly ConversationMessage[];
  readonly system?: string;
  readonly tools?: readonly ToolDefinition[];
  readonly maxTokens?: number;
  readonly timeoutMs?: number;
};

export type ToolConversationResponse = {
  readonly text: string;
  readonly toolCalls: readonly ToolCall[];
  readonly stopReason: string;
};

export type ModelProvider = {
  readonly id: ModelProviderId;
  readonly modelId: string;
  complete(request: ModelRequest): Promise<string>;
  completeDetailed?(request: ModelRequest): Promise<ModelCompletion>;
  converseTools?(request: ToolConversationRequest): Promise<ToolConversationResponse>;
};

export type BedrockCredentials = {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
};

export type BedrockSettings = {
  readonly region: string;
  readonly modelId: string;
  readonly credentials?: BedrockCredentials;
  readonly fetchImpl?: typeof fetch;
  readonly now?: Date;
};

export type OpenAiCompatibleSettings = {
  readonly baseUrl: string;
  readonly modelId: string;
  readonly apiKey: string;
  readonly fetchImpl?: typeof fetch;
};

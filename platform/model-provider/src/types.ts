export type ModelProviderId = "bedrock" | "openai-compatible";

export type ModelRequest = {
  readonly message: string;
  readonly maxTokens?: number;
};

export type ModelProvider = {
  readonly id: ModelProviderId;
  readonly modelId: string;
  complete(request: ModelRequest): Promise<string>;
};

export type BedrockSettings = {
  readonly region: string;
  readonly modelId: string;
  readonly credentials: {
    readonly accessKeyId: string;
    readonly secretAccessKey: string;
    readonly sessionToken?: string;
  };
  readonly fetchImpl?: typeof fetch;
  readonly now?: Date;
};

export type OpenAiCompatibleSettings = {
  readonly baseUrl: string;
  readonly modelId: string;
  readonly apiKey: string;
  readonly fetchImpl?: typeof fetch;
};

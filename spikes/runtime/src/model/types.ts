export interface ConverseToolUse {
  toolUseId: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ConverseToolResult {
  toolUseId: string;
  content: Array<{ text: string }>;
  status?: "success" | "error";
}

export type ConverseBlock =
  | { text: string }
  | { toolUse: ConverseToolUse }
  | { toolResult: ConverseToolResult };

export interface ConverseMessage {
  role: "user" | "assistant";
  content: ConverseBlock[];
}

export interface ConverseTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type ConverseToolChoice = { mode: "tool"; name: string } | { mode: "any" };

export interface ConverseRequest {
  modelId: string;
  /** Registry key for this call. The adapter sets it from the current rung. */
  provider?: string;
  region: string;
  system?: string;
  messages: ConverseMessage[];
  tools?: ConverseTool[];
  maxTokens?: number;
  /** Set only when the caller wants Bedrock to require a tool. */
  toolChoice?: ConverseToolChoice;
}

export interface ConverseResponse {
  stopReason: string;
  output: {
    message: {
      role: "assistant";
      content: ConverseBlock[];
    };
  };
  usage?: { inputTokens: number; outputTokens: number };
  cost?: number;
}

/**
 * The switchable Bedrock surface. Tests use a fake or a recorded response.
 * `mode: aws` uses {@link AwsBedrockConverseClient}, which calls Converse
 * in ap-southeast-2 with the configured AWS profile.
 */
export interface BedrockConverseClient {
  converse(request: ConverseRequest): Promise<ConverseResponse>;
}

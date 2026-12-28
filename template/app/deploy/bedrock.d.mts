export type SignedBedrockRequest = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
};

export function sha256Hex(data: string): string;
export function signingKey(secret: string, dateStamp: string, region: string, service: string): Uint8Array;
export function signBedrockRequest(input: {
  region: string;
  modelId: string;
  body: unknown;
  credentials: { accessKeyId?: string; secretAccessKey?: string; sessionToken?: string | undefined };
  now: Date;
}): SignedBedrockRequest;
export function visibleReplyText(parsed: unknown): string;
export function bedrockToolUseName(name: unknown): string;
export function converse(input: {
  region: string;
  modelId: string;
  message: string;
  credentials: { accessKeyId?: string; secretAccessKey?: string; sessionToken?: string | undefined };
  fetchImpl: typeof fetch;
  now?: Date;
}): Promise<string>;
export function converseDetailed(input: {
  region: string;
  modelId: string;
  message: string;
  credentials: { accessKeyId?: string; secretAccessKey?: string; sessionToken?: string | undefined };
  fetchImpl: typeof fetch;
  now?: Date;
  maxTokens?: number;
  timeoutMs?: number;
}): Promise<{ text: string; stopReason: string }>;
export function converseTools(input: {
  region: string;
  modelId: string;
  messages: readonly {
    role: "user" | "assistant";
    text?: string;
    toolCalls?: readonly { id: string; name: string; input: Record<string, unknown> }[];
    toolResults?: readonly { toolCallId: string; content: string; isError?: boolean }[];
  }[];
  system?: string;
  tools?: readonly { name: string; description: string; parameters: Record<string, unknown> }[];
  credentials: { accessKeyId?: string; secretAccessKey?: string; sessionToken?: string | undefined };
  fetchImpl: typeof fetch;
  now?: Date;
  maxTokens?: number;
  timeoutMs?: number;
}): Promise<{
  text: string;
  toolCalls: { id: string; name: string; input: Record<string, unknown> }[];
  stopReason: string;
}>;
export function credentialsFromImds(fetchImpl: typeof fetch): Promise<{
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
}>;
export function credentialsFromDefaultChain(
  fetchImpl: typeof fetch,
  env?: NodeJS.ProcessEnv,
): Promise<{
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}>;

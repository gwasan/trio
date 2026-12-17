import {
  BedrockRuntimeClient,
  ConverseCommand,
  type ConverseCommandInput,
  type ConverseCommandOutput,
} from "@aws-sdk/client-bedrock-runtime";
import { fromIni } from "@aws-sdk/credential-providers";

import { normaliseProviderResponse } from "./reply.js";
import type { BedrockConverseClient, ConverseRequest, ConverseResponse } from "./types.js";

export interface AwsSdkLike {
  send(command: ConverseCommand): Promise<ConverseCommandOutput>;
  destroy?: () => void;
}

export interface AwsClientOptions {
  region: string;
  profile?: string;
  createSdk?: (options: { region: string; profile?: string }) => AwsSdkLike;
}

export const BEDROCK_CREDENTIALS_FIX =
  "Fix: Bedrock credentials were not found for the AWS profile. Set AWS_PROFILE, or bedrock.profile, to a profile that can call Bedrock.";

export class BedrockCredentialsError extends Error {
  constructor() {
    super(BEDROCK_CREDENTIALS_FIX);
    this.name = "BedrockCredentialsError";
  }
}

export function isBedrockCredentialsError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current instanceof Error && !seen.has(current); depth += 1) {
    seen.add(current);
    if (current instanceof BedrockCredentialsError || current.name === "BedrockCredentialsError") return true;
    if (current.name === "CredentialsProviderError") return true;
    const text = current.message.toLowerCase();
    if (text.includes("could not resolve credentials") || text.includes("could not load credentials")) return true;
    current = current.cause;
  }
  return false;
}

export function defaultCreateAwsSdk(options: { region: string; profile?: string }): BedrockRuntimeClient {
  return new BedrockRuntimeClient({
    region: options.region,
    credentials: options.profile ? fromIni({ profile: options.profile }) : undefined,
  });
}

function toSdkTools(request: ConverseRequest): ConverseCommandInput["toolConfig"] {
  const tools = request.tools;
  if (!tools || tools.length === 0) return undefined;
  const toolConfig = {
    tools: tools.map((tool) => ({
      toolSpec: {
        name: tool.name,
        description: tool.description,
        inputSchema: { json: tool.inputSchema },
      },
    })),
  } as NonNullable<ConverseCommandInput["toolConfig"]>;
  if (request.toolChoice?.mode === "any") toolConfig.toolChoice = { any: {} };
  if (request.toolChoice?.mode === "tool") toolConfig.toolChoice = { tool: { name: request.toolChoice.name } };
  return toolConfig;
}

function toSdkMessages(request: ConverseRequest): ConverseCommandInput["messages"] {
  return request.messages.map((message) => ({
    role: message.role,
    content: message.content.map((block) => {
      if ("text" in block) return { text: block.text };
      if ("toolUse" in block) {
        return {
          toolUse: {
            toolUseId: block.toolUse.toolUseId,
            name: block.toolUse.name,
            input: block.toolUse.input,
          },
        };
      }
      return {
        toolResult: {
          toolUseId: block.toolResult.toolUseId,
          content: block.toolResult.content.map((part) => ({ text: part.text })),
          status: block.toolResult.status,
        },
      };
    }),
  })) as ConverseCommandInput["messages"];
}

function reasoningText(value: unknown): string {
  if (!value || typeof value !== "object") return "";
  const record = value as { reasoningText?: { text?: unknown }; text?: unknown };
  if (typeof record.reasoningText?.text === "string") return record.reasoningText.text;
  if (typeof record.text === "string") return record.text;
  return "";
}

function pushSdkBlock(blocks: unknown[], block: {
  text?: string;
  toolUse?: { name?: string; toolUseId?: string; input?: unknown };
  reasoningContent?: unknown;
  $unknown?: [string, unknown];
}): void {
  if (block.text) blocks.push({ text: block.text });
  if (block.toolUse?.name) {
    blocks.push({
      toolUse: {
        toolUseId: block.toolUse.toolUseId || block.toolUse.name,
        name: block.toolUse.name,
        input: block.toolUse.input ?? {},
      },
    });
  }
  const reasoning = reasoningText(block.reasoningContent);
  if (reasoning) blocks.push({ text: reasoning });
  const unknown = block.$unknown;
  if (!unknown) return;
  const kind = unknown[0];
  if (kind === "reasoningContent" || kind === "reasoning_content") {
    const text = reasoningText(unknown[1]);
    if (text) blocks.push({ text });
  }
}

function rawFromSdk(response: ConverseCommandOutput): unknown {
  const blocks: unknown[] = [];
  for (const block of response.output?.message?.content ?? []) pushSdkBlock(blocks, block as {
    text?: string;
    toolUse?: { name?: string; toolUseId?: string; input?: unknown };
    reasoningContent?: unknown;
    $unknown?: [string, unknown];
  });
  return {
    stopReason: response.stopReason ?? "end_turn",
    output: { message: { role: "assistant", content: blocks } },
    ...(response.usage
      ? { usage: { inputTokens: response.usage.inputTokens ?? 0, outputTokens: response.usage.outputTokens ?? 0 } }
      : {}),
  };
}

/** gpt-oss reasons by default. Low effort leaves room for the tool call inside maxTokens. */
function lowReasoningEffort(modelId: string): boolean {
  return modelId.includes("gpt-oss");
}

/**
 * Real Bedrock Converse client. Constructed only when configuration says
 * `bedrock.mode: aws`. It uses the AWS profile from configuration and the
 * configured region. The default is Sydney. This spike's tests inject a fake SDK so no credentials
 * are required.
 */
export class AwsBedrockConverseClient implements BedrockConverseClient {
  private readonly sdk: AwsSdkLike;
  readonly region: string;
  readonly profile?: string;

  constructor(options: AwsClientOptions) {
    if (!/^[a-z]{2}(-[a-z0-9]+)+$/.test(options.region)) {
      throw new Error(`region must look like ap-southeast-2 (got ${options.region})`);
    }
    this.region = options.region;
    this.profile = options.profile;
    const create = options.createSdk ?? defaultCreateAwsSdk;
    this.sdk = create({ region: options.region, profile: options.profile });
  }

  async converse(request: ConverseRequest): Promise<ConverseResponse> {
    if (request.region !== this.region) {
      throw new Error(`Converse request region ${request.region} does not match client region ${this.region}`);
    }
    const commandInput: ConverseCommandInput = {
      modelId: request.modelId,
      system: request.system ? [{ text: request.system }] : undefined,
      messages: toSdkMessages(request) as ConverseCommandInput["messages"],
      toolConfig: toSdkTools(request) as ConverseCommandInput["toolConfig"],
      inferenceConfig: request.maxTokens === undefined ? undefined : { maxTokens: request.maxTokens },
      ...(lowReasoningEffort(request.modelId) ? { outputConfig: { effort: "low" } } : {}),
    };
    let response: ConverseCommandOutput;
    try {
      response = await this.send(commandInput);
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (!lowReasoningEffort(request.modelId) || !/effort|outputConfig/i.test(message)) throw error;
      response = await this.send({ ...commandInput, outputConfig: undefined });
    }
    return normaliseProviderResponse(rawFromSdk(response));
  }

  destroy(): void {
    this.sdk.destroy?.();
  }

  private async send(input: ConverseCommandInput): Promise<ConverseCommandOutput> {
    try {
      return await this.sdk.send(new ConverseCommand(input));
    } catch (error) {
      if (isBedrockCredentialsError(error)) throw new BedrockCredentialsError();
      throw error;
    }
  }
}

export function createBedrockClient(
  config: { mode: "fake" | "aws"; region: string; profile?: string },
  fake: BedrockConverseClient,
  createSdk?: AwsClientOptions["createSdk"],
): BedrockConverseClient {
  if (config.mode === "fake") return fake;
  if (config.mode === "aws") {
    return new AwsBedrockConverseClient({ region: config.region, profile: config.profile, createSdk });
  }
  throw new Error(`Unknown bedrock mode`);
}

import {
  BedrockRuntimeClient,
  ConverseCommand,
  type ConverseCommandInput,
  type ConverseCommandOutput,
} from "@aws-sdk/client-bedrock-runtime";
import { fromIni } from "@aws-sdk/credential-providers";

import type { BedrockConverseClient, ConverseBlock, ConverseRequest, ConverseResponse } from "./types.js";

export interface AwsSdkLike {
  send(command: ConverseCommand): Promise<ConverseCommandOutput>;
  destroy?: () => void;
}

export interface AwsClientOptions {
  region: string;
  profile?: string;
  createSdk?: (options: { region: string; profile?: string }) => AwsSdkLike;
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

function fromSdkContent(content: NonNullable<NonNullable<ConverseCommandOutput["output"]>["message"]>["content"]): ConverseBlock[] {
  const blocks: ConverseBlock[] = [];
  for (const block of content ?? []) {
    if (block.text) blocks.push({ text: block.text });
    if (block.toolUse?.name && block.toolUse.toolUseId) {
      const input = block.toolUse.input;
      blocks.push({
        toolUse: {
          toolUseId: block.toolUse.toolUseId,
          name: block.toolUse.name,
          input: input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {},
        },
      });
    }
  }
  return blocks;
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
    const command = new ConverseCommand({
      modelId: request.modelId,
      system: request.system ? [{ text: request.system }] : undefined,
      messages: toSdkMessages(request) as ConverseCommandInput["messages"],
      toolConfig: toSdkTools(request) as ConverseCommandInput["toolConfig"],
      inferenceConfig: request.maxTokens === undefined ? undefined : { maxTokens: request.maxTokens },
    });
    const response = await this.sdk.send(command);
    return {
      stopReason: response.stopReason ?? "end_turn",
      output: {
        message: {
          role: "assistant",
          content: fromSdkContent(response.output?.message?.content),
        },
      },
      usage: response.usage
        ? { inputTokens: response.usage.inputTokens ?? 0, outputTokens: response.usage.outputTokens ?? 0 }
        : undefined,
    };
  }

  destroy(): void {
    this.sdk.destroy?.();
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

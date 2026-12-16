import { BaseLlm, type LlmRequest, type LlmResponse } from "@google/adk";
import type { BaseLlmConnection } from "@google/adk";

import { readAt, writeAt } from "../scheduler.js";

import { ModelAdapter } from "./adapter.js";
import type { ConverseBlock, ConverseMessage, ConverseResponse, ConverseTool } from "./types.js";

interface LoosePart {
  text?: string;
  functionCall?: { name?: string; args?: Record<string, unknown>; id?: string };
  functionResponse?: { name?: string; id?: string; response?: Record<string, unknown> };
}

interface LooseContent {
  role?: string;
  parts?: LoosePart[];
}

interface LooseDeclaration {
  name?: string;
  description?: string;
  parameters?: unknown;
  parametersJsonSchema?: unknown;
}

const TYPE_NAMES: Record<string, string> = {
  OBJECT: "object",
  STRING: "string",
  NUMBER: "number",
  INTEGER: "integer",
  BOOLEAN: "boolean",
  ARRAY: "array",
};

function toJsonSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return { type: "object" };
  }
  const record = schema as Record<string, unknown>;
  if (typeof record.type === "string" && record.type === record.type.toLowerCase()) {
    return record;
  }
  const out: Record<string, unknown> = {};
  if (typeof record.type === "string") {
    out.type = readAt<string>(TYPE_NAMES, record.type) ?? record.type.toLowerCase();
  }
  if (typeof record.description === "string") out.description = record.description;
  if (record.properties && typeof record.properties === "object" && !Array.isArray(record.properties)) {
    const properties: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record.properties as Record<string, unknown>)) {
      writeAt(properties, key, toJsonSchema(value));
    }
    out.properties = properties;
  }
  if (Array.isArray(record.required)) out.required = record.required;
  if (record.items) out.items = toJsonSchema(record.items);
  return out;
}

function textFrom(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textFrom).filter(Boolean).join("\n");
  if (value && typeof value === "object") {
    const record = value as { text?: string; parts?: Array<{ text?: string }> };
    if (typeof record.text === "string") return record.text;
    if (record.parts) return record.parts.map((part) => part.text ?? "").join("");
  }
  return "";
}

function toolsFrom(request: LlmRequest): ConverseTool[] {
  const configured = request.config?.tools;
  if (!Array.isArray(configured)) return [];
  const tools: ConverseTool[] = [];
  for (const tool of configured) {
    if (!tool || typeof tool !== "object" || !("functionDeclarations" in tool)) continue;
    const declarations = (tool as { functionDeclarations?: LooseDeclaration[] }).functionDeclarations ?? [];
    for (const declaration of declarations) {
      if (!declaration.name) continue;
      const schema = declaration.parametersJsonSchema ?? declaration.parameters;
      tools.push({
        name: declaration.name,
        description: declaration.description ?? "",
        inputSchema: toJsonSchema(schema),
      });
    }
  }
  return tools;
}

function messagesFrom(contents: LlmRequest["contents"]): ConverseMessage[] {
  const messages: ConverseMessage[] = [];
  for (const content of contents as LooseContent[]) {
    const blocks: ConverseBlock[] = [];
    for (const part of content.parts ?? []) {
      if (typeof part.text === "string" && part.text) {
        blocks.push({ text: part.text });
      } else if (part.functionCall?.name) {
        blocks.push({
          toolUse: {
            toolUseId: part.functionCall.id || part.functionCall.name,
            name: part.functionCall.name,
            input: part.functionCall.args ?? {},
          },
        });
      } else if (part.functionResponse?.name) {
        blocks.push({
          toolResult: {
            toolUseId: part.functionResponse.id || part.functionResponse.name,
            content: [{ text: JSON.stringify(part.functionResponse.response ?? {}) }],
            status: "success",
          },
        });
      }
    }
    if (blocks.length === 0) continue;
    const role = content.role === "model" || content.role === "assistant" ? "assistant" : "user";
    messages.push({ role, content: blocks });
  }
  return messages;
}

function toLlmResponse(response: ConverseResponse): LlmResponse {
  const parts: LlmResponse["content"] extends infer _T ? Array<LoosePart> : never = [];
  for (const block of response.output.message.content) {
    if ("text" in block) parts.push({ text: block.text });
    else if ("toolUse" in block) {
      parts.push({
        functionCall: {
          name: block.toolUse.name,
          id: block.toolUse.toolUseId,
          args: block.toolUse.input,
        },
      });
    }
  }
  return {
    content: { role: "model", parts },
    turnComplete: response.stopReason !== "tool_use",
  };
}

/**
 * ADK model that speaks the Bedrock Converse shape through a {@link ModelAdapter}.
 * Live streaming is refused: agents wake on events, they do not hold a socket open.
 */
export class BedrockLlm extends BaseLlm {
  static override readonly supportedModels: Array<string | RegExp> = [/^bedrock\./];

  constructor(
    private readonly adapter: ModelAdapter,
    private readonly sleep: (ms: number) => Promise<void>,
  ) {
    super({ model: adapter.currentModelId() });
  }

  async *generateContentAsync(llmRequest: LlmRequest, _stream = false): AsyncGenerator<LlmResponse, void> {
    const system = textFrom(llmRequest.config?.systemInstruction);
    const response = await this.adapter.converseReliably(
      {
        system: system || undefined,
        messages: messagesFrom(llmRequest.contents),
        tools: toolsFrom(llmRequest),
      },
      this.sleep,
    );
    yield toLlmResponse(response);
  }

  connect(_llmRequest: LlmRequest): Promise<BaseLlmConnection> {
    return Promise.reject(new Error("Live model connections are not used. Agents wake on events."));
  }
}

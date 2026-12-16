import type { ComponentCatalog } from "./catalog.ts";
import { CATALOG_ID, MESSAGE_VERSION, SURFACE_ID } from "./protocol.ts";
import { openRegistryTransport, providerSelection } from "./provider.ts";
import { acceptRenderInput, renderToolSchema } from "./schema.ts";

export type ModelPrompt = {
  readonly catalog: ComponentCatalog;
  readonly text: string;
  readonly callTool: (name: string) => Promise<unknown>;
};

export type ModelClient = {
  compose(prompt: ModelPrompt): Promise<unknown>;
  costUsd?: () => number;
};

export type ToolCall = {
  readonly toolUseId: string;
  readonly name: string;
  readonly input: unknown;
};

export type TransportBlock =
  | { readonly text: string }
  | { readonly toolUse: ToolCall }
  | { readonly toolResult: { readonly toolUseId: string; readonly content: readonly { readonly text: string }[] } };

export type TransportMessage = {
  readonly role: "user" | "assistant";
  readonly content: readonly TransportBlock[];
};

export type TransportTool = {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
};

export type TransportRequest = {
  readonly modelId: string;
  readonly provider: string;
  readonly region: string;
  readonly system: string;
  readonly messages: readonly TransportMessage[];
  readonly tools: readonly TransportTool[];
  readonly maxTokens: number;
};

export type TransportResponse = {
  readonly stopReason: string;
  readonly output: { readonly message: { readonly role: "assistant"; readonly content: readonly TransportBlock[] } };
  readonly usage?: { readonly inputTokens: number; readonly outputTokens: number };
  readonly cost?: number;
};

export type ModelTransport = {
  readonly modelId: string;
  readonly provider: string;
  readonly region: string;
  spentUsd?: () => number;
  converse(request: TransportRequest): Promise<TransportResponse>;
};

export const TOOL_ARGUMENTS_REJECTED =
  "The tool arguments were not a JSON object. Call render with messages that match the catalog schema.";
export const RENDER_REJECTED =
  "The render tool input did not match the catalog schema. Include one component with id root and only catalog props.";
export const PLAIN_REJECTED = "Plain content is not a graphical answer. Call the render tool.";

const maxRounds = 4;
const maxInvalidRetries = 2;

export function liveModel(): ModelClient | undefined {
  if (providerSelection() === undefined) return undefined;
  const state = { usd: 0 };
  let opened: Promise<ModelTransport> | undefined;
  return {
    costUsd() {
      return state.usd;
    },
    async compose(prompt) {
      opened ??= openRegistryTransport();
      const transport = await opened;
      const wrapped: ModelTransport = {
        modelId: transport.modelId,
        provider: transport.provider,
        region: transport.region,
        async converse(request) {
          try {
            return await transport.converse(request);
          } finally {
            state.usd = transport.spentUsd?.() ?? state.usd;
          }
        },
      };
      return composeWithTransport(wrapped, prompt);
    },
  };
}

export function stripReasoning(text: string): string {
  return text.replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, "").replace(/<reasoning>[\s\S]*$/gi, "").trim();
}

export function toolInputObject(input: unknown): Record<string, unknown> | undefined {
  if (typeof input === "string") {
    try {
      const parsed: unknown = JSON.parse(stripReasoning(input));
      return isRecord(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  return isRecord(input) ? input : undefined;
}

/**
 * One render tool, schema from the catalog. Invalid tool arguments are not
 * sent back. A failed attempt is retried at most twice, with the validation
 * error as the next user message. Plain text is never the answer.
 */
export async function composeWithTransport(transport: ModelTransport, prompt: ModelPrompt): Promise<unknown> {
  const tools = toolList(prompt.catalog);
  const messages: TransportMessage[] = [{ role: "user", content: [{ text: prompt.text }] }];
  let invalidRetries = 0;
  for (let round = 0; round < maxRounds; round += 1) {
    let response: TransportResponse;
    try {
      response = await transport.converse({
        modelId: transport.modelId,
        provider: transport.provider,
        region: transport.region,
        system: instructions(prompt.catalog),
        messages,
        tools,
        maxTokens: 4096,
      });
    } catch (error) {
      if (invalidRetries >= maxInvalidRetries) return undefined;
      invalidRetries += 1;
      messages.push({ role: "user", content: [{ text: `${safeError(error)} Call the render tool.` }] });
      continue;
    }
    const calls = response.output.message.content.filter(isToolUse);
    if (calls.length === 0) {
      if (invalidRetries >= maxInvalidRetries) return undefined;
      invalidRetries += 1;
      messages.push({ role: "user", content: [{ text: PLAIN_REJECTED }] });
      continue;
    }
    const problems: string[] = [];
    const ready: { id: string; name: string; input: Record<string, unknown> }[] = [];
    let rendered: unknown[] | undefined;
    for (const block of calls) {
      const input = toolInputObject(block.toolUse.input);
      if (input === undefined) {
        problems.push(TOOL_ARGUMENTS_REJECTED);
        continue;
      }
      if (block.toolUse.name === "render") {
        const accepted = acceptRenderInput(input);
        if (accepted === undefined) problems.push(RENDER_REJECTED);
        else rendered = accepted;
        continue;
      }
      if (!prompt.catalog.tools.some((tool) => tool.name === block.toolUse.name)) {
        problems.push("That tool is not registered.");
        continue;
      }
      ready.push({ id: block.toolUse.toolUseId, name: block.toolUse.name, input });
    }
    if (problems.length > 0) {
      if (invalidRetries >= maxInvalidRetries) return undefined;
      invalidRetries += 1;
      messages.push({ role: "user", content: [{ text: [...new Set(problems)].join(" ") }] });
      continue;
    }
    if (rendered !== undefined) return rendered;
    const results: TransportBlock[] = [];
    for (const item of ready) {
      const value = await prompt.callTool(item.name);
      results.push({ toolResult: { toolUseId: item.id, content: [{ text: jsonText(value) }] } });
    }
    messages.push({
      role: "assistant",
      content: ready.map((item) => ({ toolUse: { toolUseId: item.id, name: item.name, input: item.input } })),
    });
    messages.push({ role: "user", content: results });
  }
  return undefined;
}

function toolList(catalog: ComponentCatalog): TransportTool[] {
  return [
    {
      name: "render",
      description: "Return the graphical answer. Arguments must match the catalog schema.",
      inputSchema: renderToolSchema(),
    },
    ...catalog.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
    })),
  ];
}

function instructions(catalog: ComponentCatalog): string {
  const components = catalog.components
    .map((component) => `${component.id} (${component.kind}): ${component.description} Required: ${component.required.join(", ") || "none"}.`)
    .join("\n");
  const tools = catalog.tools.map((tool) => `${tool.name}: ${tool.description}`).join("\n");
  return [
    "Call a data tool when you need rows. Then call render once.",
    "render.components is the catalog view. One component has id root. Use at most 8 components.",
    "Props are JSON values. Do not write a separate answer, and do not send HTML or JavaScript.",
    `version is ${MESSAGE_VERSION}. surfaceId is ${SURFACE_ID}. catalogId is ${CATALOG_ID}.`,
    "Components:",
    components,
    "Tools:",
    tools,
  ].join("\n");
}

function isToolUse(block: TransportBlock): block is { toolUse: ToolCall } {
  return "toolUse" in block;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonText(value: unknown): string {
  let text = "";
  try {
    text = JSON.stringify(value) ?? "";
  } catch {
    text = "";
  }
  return text.replaceAll("<", "").replaceAll(">", "").slice(0, 8000);
}

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  const clean = message.replace(/\s+/g, " ").trim().slice(0, 160);
  if (clean === "" || clean.includes("{") || clean.includes("}") || clean.includes("<") || clean.includes(">")) {
    return "The model call failed.";
  }
  if (/AKIA|sk-|secret|token/i.test(clean)) return "The model call failed.";
  if (!/^[A-Za-z0-9 .,'’:$()-]+$/.test(clean)) return "The model call failed.";
  return clean;
}

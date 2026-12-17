import type { ComponentCatalog } from "./catalog.ts";
import { attachKnownIds, ungroundedValues } from "./content.ts";
import { CATALOG_ID, MESSAGE_VERSION, SURFACE_ID } from "./protocol.ts";
import { normaliseRenderInput, openRegistryTransport, providerSelection } from "./provider.ts";
import { acceptRenderInput, explainRenderInput, renderToolSchema } from "./schema.ts";

export type ReplyAttempt = {
  prompt: string;
  attempt: number;
  raw: unknown;
  errors: string[];
};

export type ModelPrompt = {
  readonly catalog: ComponentCatalog;
  readonly text: string;
  readonly callTool: (name: string) => Promise<unknown>;
  readonly replyLog?: ReplyAttempt[];
};

export type ModelUsage = { readonly inputTokens: number; readonly outputTokens: number };

export type ModelClient = {
  compose(prompt: ModelPrompt): Promise<unknown>;
  costUsd?: () => number;
  usage?: () => ModelUsage;
  modelId?: () => string;
  replies?: () => readonly ReplyAttempt[];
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
  readonly toolChoice?: { readonly mode: "tool"; readonly name: string } | { readonly mode: "any" };
};

export type TransportResponse = {
  readonly stopReason: string;
  readonly output: { readonly message: { readonly role: "assistant"; readonly content: readonly TransportBlock[] } };
  readonly usage?: { readonly inputTokens: number; readonly outputTokens: number };
  readonly cost?: number;
  readonly raw?: unknown;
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
export const INSTRUCTION_LEAD = "Instruction for your next tool call. Do not copy this instruction into the answer.";

const maxRounds = 6;
const maxInvalidRetries = 2;

export function liveModel(): ModelClient | undefined {
  if (providerSelection() === undefined) return undefined;
  const state = { usd: 0, inputTokens: 0, outputTokens: 0, modelId: "", replies: [] as ReplyAttempt[] };
  let opened: Promise<ModelTransport> | undefined;
  return {
    costUsd() {
      return state.usd;
    },
    usage() {
      return { inputTokens: state.inputTokens, outputTokens: state.outputTokens };
    },
    modelId() {
      return state.modelId;
    },
    replies() {
      return state.replies;
    },
    async compose(prompt) {
      opened ??= openRegistryTransport();
      const transport = await opened;
      state.modelId = transport.modelId;
      const wrapped: ModelTransport = {
        modelId: transport.modelId,
        provider: transport.provider,
        region: transport.region,
        async converse(request) {
          try {
            const response = await transport.converse(request);
            state.inputTokens += response.usage?.inputTokens ?? 0;
            state.outputTokens += response.usage?.outputTokens ?? 0;
            return response;
          } finally {
            state.usd = transport.spentUsd?.() ?? state.usd;
          }
        },
      };
      return composeWithTransport(wrapped, { ...prompt, replyLog: state.replies });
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
 * sent back. A failed attempt is retried at most twice, with the path and
 * the problem as the next user message. Plain text is never the answer.
 * Named tool choice is documented for Claude 3 and Nova. Other Bedrock
 * models are asked to call a tool. A provider that rejects tool choice is
 * retried without it, and that rejection does not use a validation retry.
 */
export async function composeWithTransport(transport: ModelTransport, prompt: ModelPrompt): Promise<unknown> {
  const tools = toolList(prompt.catalog);
  const messages: TransportMessage[] = [{ role: "user", content: [{ text: prompt.text }] }];
  const seenResults: unknown[] = [];
  let invalidRetries = 0;
  let force = initialToolChoice(transport);
  let attempt = 0;
  for (let round = 0; round < maxRounds; round += 1) {
    let response: TransportResponse;
    const choice = toolChoiceFor(force);
    attempt += 1;
    try {
      response = await transport.converse({
        modelId: transport.modelId,
        provider: transport.provider,
        region: transport.region,
        system: modelInstructions(prompt.catalog),
        messages: messages.map((message) => ({ role: message.role, content: [...message.content] })),
        tools,
        maxTokens: 4096,
        ...(choice === undefined ? {} : { toolChoice: choice }),
      });
    } catch (error) {
      const invalidInput = invalidToolInput(error);
      if (invalidInput) stripLastToolExchange(messages);
      const failure = invalidInput
        ? "The tool input was invalid. Call render with one JSON object. Do not repeat the previous tool input."
        : safeError(error);
      prompt.replyLog?.push({ prompt: prompt.text, attempt, raw: null, errors: [failure] });
      if (force !== "off" && toolChoiceUnsupported(error)) {
        force = force === "tool" ? "any" : "off";
        continue;
      }
      if (invalidRetries >= maxInvalidRetries) return undefined;
      invalidRetries += 1;
      messages.push({ role: "user", content: [{ text: feedback([failure]) }] });
      continue;
    }
    const calls = response.output.message.content.filter(isToolUse);
    if (calls.length === 0) {
      if (invalidRetries >= maxInvalidRetries) return undefined;
      invalidRetries += 1;
      messages.push({ role: "user", content: [{ text: feedback([PLAIN_REJECTED]) }] });
      continue;
    }
    const problems: string[] = [];
    const ready: { id: string; name: string; input: Record<string, unknown> }[] = [];
    const renders = calls.filter((block) => block.toolUse.name === "render");
    if (renders.length > 1) problems.push("send exactly one render call");
    let rendered: unknown[] | undefined;
    for (const block of calls) {
      const input = toolInputObject(block.toolUse.input);
      if (input === undefined) {
        problems.push(TOOL_ARGUMENTS_REJECTED);
        continue;
      }
      if (block.toolUse.name === "render") {
        if (renders.length !== 1) {
          const prepared = attachKnownIds(normaliseRenderInput(input), seenResults);
          if (echoesInstruction(prepared)) problems.push("Do not copy the instruction into the answer.");
          problems.push(...ungroundedValues(componentsFrom(prepared), prompt.text, seenResults));
          if (acceptRenderInput(prepared) === undefined) problems.push(...explainRenderInput(prepared));
          continue;
        }
        const prepared = attachKnownIds(normaliseRenderInput(input), seenResults);
        if (echoesInstruction(prepared)) problems.push("Do not copy the instruction into the answer.");
        const invented = ungroundedValues(componentsFrom(prepared), prompt.text, seenResults);
        if (invented.length > 0) problems.push(...invented);
        const accepted = acceptRenderInput(prepared);
        if (accepted === undefined) problems.push(...explainRenderInput(prepared));
        else if (invented.length === 0 && !echoesInstruction(prepared)) rendered = accepted;
        continue;
      }
      if (!prompt.catalog.tools.some((tool) => tool.name === block.toolUse.name)) {
        problems.push(unknownTool(block.toolUse.name, prompt.catalog));
        continue;
      }
      if (seenResults.length + ready.length >= prompt.catalog.maxDataCalls) {
        problems.push(`Data call budget is ${prompt.catalog.maxDataCalls}. Call render now.`);
        continue;
      }
      ready.push({ id: block.toolUse.toolUseId, name: block.toolUse.name, input: {} });
    }
    const errors = [...new Set(problems)];
    prompt.replyLog?.push({ prompt: prompt.text, attempt, raw: response.raw ?? response.output, errors });
    if (problems.length > 0) {
      if (invalidRetries >= maxInvalidRetries) return undefined;
      invalidRetries += 1;
      messages.push({ role: "user", content: [{ text: feedback(problems) }] });
      continue;
    }
    if (rendered !== undefined) return rendered;
    const results: TransportBlock[] = [];
    for (const item of ready) {
      const value = await prompt.callTool(item.name);
      seenResults.push(value);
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
  const example = exampleCall(catalog);
  return [
    {
      name: "render",
      description: renderDescription(catalog, example),
      inputSchema: renderToolSchema(),
    },
    ...catalog.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
    })),
  ];
}

export function modelInstructions(catalog: ComponentCatalog): string {
  const components = catalog.components.map((component) => componentLine(component, actionNames(catalog))).join("\n");
  const tools = catalog.tools.map((tool) => `${tool.name}: ${tool.description}`).join("\n");
  const example = exampleCall(catalog);
  const actions = catalog.actions.map((action) => action.name).join(", ");
  const text = catalog.components.find((component) => component.required.includes("text") && component.kind === "basic");
  return [
    "Call a data tool when you need rows. Then call render once.",
    "Choose the component whose Use when line matches the request. A component whose Use when line does not match is wrong.",
    "Components:",
    components,
    shapeRules(),
    example === "" ? "" : `Example call: ${example}`,
    "The example shows the shape only. Do not copy its component when another Use when line matches.",
    formExample(catalog),
    `Actions: ${actions}. Do not invent an action.`,
    `When nothing matches, use only ${text?.id ?? catalog.fallbackComponent}. Do not call a data tool.`,
    "Props are JSON values. Do not write a separate answer, and do not send HTML or JavaScript.",
    `version is ${MESSAGE_VERSION}. surfaceId is ${SURFACE_ID}. catalogId is ${CATALOG_ID}.`,
    "Tools:",
    tools,
  ]
    .filter((line) => line !== "")
    .join("\n");
}

function componentLine(component: ComponentCatalog["components"][number], actions: readonly string[]): string {
  const use = component.useWhen === "" ? component.description : `Use when ${component.useWhen}`;
  const together = component.together.length === 0 ? "" : ` Together: ${component.together.join(", ")}.`;
  const required = component.required.length === 0 ? "Required: none." : `Required: ${component.required.join(", ")}. Omit none of them.`;
  const shapes = Object.entries(component.properties)
    .map(([key, schema]) => propertyPhrase(key, schema, actions))
    .join("; ");
  const series = component.bind.series;
  const grouped = isRecord(series) && typeof series.by === "string" ? ` Labels are one per ${series.by} group, not one label per row.` : "";
  return `${component.id}: ${use} ${required}${together} Shapes: ${shapes}.${grouped}`;
}

function actionNames(catalog: ComponentCatalog): string[] {
  return catalog.actions.map((action) => action.name);
}

function renderDescription(catalog: ComponentCatalog, example: string): string {
  const lines = catalog.components.map((component) => componentLine(component, actionNames(catalog))).join(" ");
  const sample = example === "" ? "" : ` Example: ${example}`;
  return `Return the graphical answer. Choose by Use when. ${lines} ${shapeRules()}${sample} The example shows the shape only.`;
}

function shapeRules(): string {
  return "One component has id root. Each component has id and component. Put every prop on the component. Do not use a field named type. Do not nest props. Do not send components as a string. Send exactly one render call.";
}

export function propertyPhrase(name: string, schema: unknown, actions: readonly string[] = []): string {
  if (name === "action" && actions.length > 0 && isRecord(schema)) {
    const list = actions.join(", ");
    if (schema.type === "object" && isRecord(schema.properties) && isRecord(schema.properties.event)) {
      return `${name} is an object with event.name, one of ${list}`;
    }
    if (schema.$ref === "#/$defs/id" || schema.type === "string") return `${name} is one of ${list}`;
  }
  if (!isRecord(schema)) return `${name} is a value`;
  if (schema.$ref === "#/$defs/id") return `${name} is a string id`;
  if (schema.$ref === "#/$defs/text" || schema.$ref === "#/$defs/longText" || schema.type === "string") return `${name} is a string`;
  if (schema.type === "number" || schema.type === "integer") return `${name} is a number`;
  if (Array.isArray(schema.enum)) {
    const values = schema.enum.filter((item): item is string => typeof item === "string");
    return values.length > 0 ? `${name} is one of ${values.join(", ")}` : `${name} is a value`;
  }
  if (schema.type === "array") {
    return isRecord(schema.items) && schema.items.$ref === "#/$defs/id" ? `${name} is an array of string ids` : `${name} is an array`;
  }
  if (schema.type === "object" && isRecord(schema.properties) && isRecord(schema.properties.event)) return `${name} is an object with event.name`;
  if (schema.type === "object") return `${name} is an object`;
  return `${name} is a value`;
}

function formExample(catalog: ComponentCatalog): string {
  const field = catalog.components.find((component) => component.together.length >= 2 && component.prompt !== "" && component.action !== "");
  const textId = field?.together[0];
  const buttonId = field?.together[1];
  if (field === undefined || textId === undefined || buttonId === undefined) return "";
  const input = {
    title: field.prompt,
    components: [
      { id: "root", component: catalog.layout, children: ["prompt", "field", "submit"] },
      { id: "prompt", component: textId, text: field.prompt },
      { id: "field", component: field.id, label: field.prompt },
      { id: "button-label", component: textId, text: field.button === "" ? "Send" : field.button },
      { id: "submit", component: buttonId, child: "button-label", action: { event: { name: field.action } } },
    ],
  };
  if (acceptRenderInput(input) === undefined) return "";
  const layout = catalog.components.find((component) => component.id === catalog.layout);
  const button = catalog.components.find((component) => component.id === buttonId);
  const names = actionNames(catalog);
  const phrases = [
    layout === undefined ? "" : propertyPhrase("children", layout.properties.children, names),
    button === undefined ? "" : propertyPhrase("action", button.properties.action, names),
  ].filter((line) => line !== "");
  return `Form example: ${JSON.stringify(input)} ${phrases.join(". ")}.`;
}

function componentsFrom(input: Record<string, unknown>): unknown[] {
  return Array.isArray(input.components) ? input.components : [];
}

function unknownTool(name: string, catalog: ComponentCatalog): string {
  const available = catalog.tools.map((tool) => tool.name).join(", ");
  const shown = /^[A-Za-z0-9_.:-]{1,128}$/.test(name) ? `'${name}'` : "that name";
  return `unknown tool ${shown}; available: ${available}`;
}

function exampleCall(catalog: ComponentCatalog): string {
  const ordered = catalog.components
    .filter((component) => component.id !== catalog.layout)
    .filter((component) => component.required.every((key) => simpleProperty(component.properties[key])))
    .sort((left, right) => left.required.length - right.required.length || left.id.localeCompare(right.id));
  for (const component of ordered) {
    const props: Record<string, unknown> = { id: "root", component: component.id };
    for (const key of component.required) props[key] = exampleValue(component.properties[key]);
    const input = { title: "Answer", components: [props] };
    if (acceptRenderInput(input) !== undefined) return JSON.stringify(input);
  }
  return "";
}

function simpleProperty(schema: unknown): boolean {
  if (!isRecord(schema)) return false;
  if (typeof schema.$ref === "string") return true;
  if (schema.type === "string") return true;
  return Array.isArray(schema.enum) && schema.enum.every((item) => typeof item === "string");
}

function exampleValue(schema: unknown): unknown {
  if (!isRecord(schema)) return "value";
  if (Array.isArray(schema.enum) && typeof schema.enum[0] === "string") return schema.enum[0];
  if (schema.type === "number" || schema.type === "integer") return 0;
  return "value";
}

type ToolForce = "tool" | "any" | "off";

function initialToolChoice(transport: ModelTransport): ToolForce {
  if (transport.provider !== "bedrock") return "off";
  if (/anthropic[.-]|amazon\.nova|\.nova[-.]|nova-/i.test(transport.modelId)) return "tool";
  return "any";
}

function toolChoiceFor(force: ToolForce): TransportRequest["toolChoice"] {
  if (force === "tool") return { mode: "tool", name: "render" };
  if (force === "any") return { mode: "any" };
  return undefined;
}

function toolChoiceUnsupported(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return /tool.?choice/i.test(message);
}

function feedback(lines: readonly string[]): string {
  const text = [...new Set(lines)].join("; ").replaceAll("<", "").replaceAll(">", "").slice(0, 900);
  return text === "" ? `${INSTRUCTION_LEAD} ${RENDER_REJECTED}` : `${INSTRUCTION_LEAD} ${text}`;
}

export function echoesInstruction(value: unknown): boolean {
  const blob = JSON.stringify(value) ?? "";
  return [INSTRUCTION_LEAD, "invented value", "Call a data tool before render", "send exactly one render call", "Data call budget", "Do not copy the instruction"].some((phrase) =>
    blob.includes(phrase),
  );
}

function invalidToolInput(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return /toolUse\.input is invalid/i.test(message);
}

function stripLastToolExchange(messages: TransportMessage[]): void {
  const last = messages[messages.length - 1];
  const previous = messages[messages.length - 2];
  if (last?.role !== "user" || previous?.role !== "assistant") return;
  if (!last.content.some((block) => "toolResult" in block)) return;
  if (!previous.content.some((block) => "toolUse" in block)) return;
  messages.pop();
  messages.pop();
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

import { loadCatalog, type ComponentCatalog } from "./catalog.ts";
import { composeFixture, type Turn } from "./compose.ts";
import { rootComponent } from "./messages.ts";
import type { ModelClient } from "./model.ts";
import { catalogFile } from "./paths.ts";
import { validateCatalog } from "./schema.ts";
import { GRAPHICAL_FAILURE, recordGraphicalFailure } from "./telemetry.ts";
import { runTool, type ToolContext } from "./tools.ts";

export type AnswerRequest = {
  readonly team: string;
  readonly body: unknown;
  readonly appRoot: string;
  readonly transitionsFile: string;
  readonly fixtures: boolean;
  readonly now: Date;
  readonly token: string;
  readonly tokenEnv: string;
  readonly repository: string;
  readonly model?: ModelClient;
};

export type ChatResult = {
  readonly status: number;
  readonly body: Record<string, unknown>;
};

export async function answerTurn(request: AnswerRequest): Promise<ChatResult> {
  try {
    return await turn(request);
  } catch (error) {
    return { status: 422, body: { error: publicError(error, request.token) } };
  }
}

async function turn(request: AnswerRequest): Promise<ChatResult> {
  const catalog = loadCatalog(catalogFile());
  const parsed = parseTurn(request.body);
  if (parsed === undefined) return reject(400, "The message was not a catalog request.");
  const context = toolContext(request, catalog);
  if (request.model !== undefined) {
    let drafted: unknown;
    try {
      drafted = await request.model.compose({
        catalog,
        text: parsed.kind === "text" ? parsed.text : `${parsed.name} ${JSON.stringify(parsed.context)}`,
        callTool: (name) => callTool(catalog, context, name),
      });
    } catch {
      drafted = undefined;
    }
    if (Array.isArray(drafted) && validateCatalog(drafted)) return deliver(rootComponent(drafted), drafted, false);
    recordGraphicalFailure();
    return { status: 200, body: { error: GRAPHICAL_FAILURE, failed: true, fallback: false, text: GRAPHICAL_FAILURE } };
  }
  const composed = await composeFixture(catalog, parsed, context);
  if (!validateCatalog(composed.messages)) return reject(422, "The answer did not match the catalog.");
  return deliver(rootComponent(composed.messages), composed.messages, composed.fallback);
}

async function callTool(catalog: ComponentCatalog, context: ToolContext, name: string): Promise<unknown> {
  if (!catalog.tools.some((tool) => tool.name === name)) return { error: "That tool is not registered." };
  try {
    return await runTool(name, context);
  } catch (error) {
    return { error: publicError(error, context.token) };
  }
}

function toolContext(request: AnswerRequest, catalog: ComponentCatalog): ToolContext {
  return {
    catalog,
    team: request.team,
    appRoot: request.appRoot,
    transitionsFile: request.transitionsFile,
    fixtures: request.fixtures,
    now: request.now,
    token: request.token,
    tokenEnv: request.tokenEnv,
    repository: request.repository,
  };
}

function deliver(component: string, messages: unknown[], fallback: boolean): ChatResult {
  return { status: 200, body: { intent: component, component, fallback, messages } };
}

function reject(status: number, error: string): ChatResult {
  return { status, body: { error } };
}

function parseTurn(body: unknown): Turn | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  if ("action" in body) {
    const action = (body as { action?: unknown }).action;
    if (typeof action !== "object" || action === null) return undefined;
    const record = action as Record<string, unknown>;
    if (typeof record.name !== "string" || record.name === "") return undefined;
    const context: Record<string, string> = {};
    if (typeof record.context === "object" && record.context !== null && !Array.isArray(record.context)) {
      for (const [key, value] of Object.entries(record.context)) {
        if (typeof value === "string") context[key] = value;
      }
    }
    return { kind: "action", name: record.name, context };
  }
  if (!("text" in body)) return undefined;
  const text = (body as { text?: unknown }).text;
  if (typeof text !== "string" || text.trim() === "") return undefined;
  return { kind: "text", text };
}

function publicError(error: unknown, token: string): string {
  const message = error instanceof Error ? error.message : "";
  if (!message.startsWith("Fix: ") || message.length > 200 || /[<>]/.test(message)) return "The answer could not be built.";
  if (token !== "" && message.includes(token)) return "The answer could not be built.";
  return message;
}

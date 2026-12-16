import { join } from "node:path";

import { loadCatalog, matchAction, type IntentCatalog } from "./catalog.ts";
import { catalogFile, fixtureRoot } from "./paths.ts";
import { stateDiagram } from "./diagram.ts";
import { readFeatures, type Feature, type FeatureMove } from "./features.ts";
import { mergedPullRequests, type PullRequest } from "./github.ts";
import { chartMessage, diagramMessage, groupedMessage, tableMessage } from "./messages.ts";
import { resolveComponent, type ModelClient } from "./model.ts";
import { validateCatalog } from "./schema.ts";
import { latestTo, readTransitions, windowMoves, type TransitionTable } from "./states.ts";
import { isSafeId, plain } from "./text.ts";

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
  const action = actionOf(request.body);
  if (action !== undefined) return actionReply(request, catalog, action);
  const text = textOf(request.body);
  if (text === undefined) return reject(400, "The message was not a catalog request.");
  const resolved = await resolveComponent(catalog, text, request.model);
  if (resolved === undefined) {
    const known = matchPhraseText(catalog, text);
    const error = known
      ? "The model picked a component the catalog does not assign to that request."
      : "That request is not in the catalog.";
    return reject(422, error);
  }
  const messages = await messagesFor(request, catalog, resolved.component, resolved.intent);
  return deliver(resolved.intent, resolved.component, messages);
}

function matchPhraseText(catalog: IntentCatalog, text: string): boolean {
  return catalog.phrases.some((phrase) => phrase.text.trim().replaceAll(/\s+/g, " ").toLowerCase() === text.trim().replaceAll(/\s+/g, " ").toLowerCase());
}

async function actionReply(
  request: AnswerRequest,
  catalog: IntentCatalog,
  action: { name: string; context: Record<string, string> },
): Promise<ChatResult> {
  const known = matchAction(catalog, action.name);
  if (known === undefined) return reject(422, "That action is not in the catalog.");
  const features = readFeatures(specsRoot(request), request.team, catalog.size);
  if (action.name === "show_state") {
    const state = action.context.state;
    if (state === undefined || !isSafeId(state)) return reject(422, "That state is not in the catalog.");
    const table = readTransitions(request.transitionsFile);
    if (!table.states.includes(state)) return reject(422, "That state is not in the catalog.");
    const moves = await movesFor(request, catalog, features);
    const rows = features.filter((feature) => latestTo(moves, feature.id) === state);
    return deliver(
      known.name === "show_state" ? "state_items" : known.name,
      "Table",
      tableMessage(
        plain(`Items in ${state}`, "Items"),
        ["identifier", "state", "size"],
        rows.map((feature) => ({ id: feature.id, cells: [feature.id, feature.state, feature.size] })),
        "show_row",
      ),
    );
  }
  if (action.name === "show_row") {
    const id = action.context.id;
    const feature = features.find((item) => item.id === id);
    if (feature === undefined) return reject(422, "That item is not on this team.");
    return deliver("item_detail", "Table", detailTable(feature));
  }
  if (action.name === "show_pull") {
    const pulls = await pullsFor(request);
    const pull = pulls.find((item) => item.number === action.context.id);
    if (pull === undefined) return reject(422, "That pull request is not in the list.");
    return deliver("pull_request_detail", "Table", pullTable(pull));
  }
  return reject(422, "That action is not in the catalog.");
}

async function messagesFor(request: AnswerRequest, catalog: IntentCatalog, component: string, intent: string): Promise<unknown[]> {
  const features = readFeatures(specsRoot(request), request.team, catalog.size);
  if (component === "Table" && intent === "merged_pull_requests") {
    const pulls = await pullsFor(request);
    return tableMessage(
      "Merged pull requests",
      ["number", "title", "merged"],
      pulls
        .filter((pull) => isSafeId(pull.number))
        .map((pull) => ({
          id: pull.number,
          cells: [pull.number, plain(pull.title, pull.number), plain(pull.merged, pull.number)],
        })),
      "show_pull",
    );
  }
  if (component === "GroupedList") {
    return groupedMessage(
      "Big and small features",
      features.filter((feature) => feature.size === "big").map(itemOf),
      features.filter((feature) => feature.size === "small").map(itemOf),
    );
  }
  if (component === "Chart") {
    const big = features.filter((feature) => feature.size === "big").length;
    const small = features.filter((feature) => feature.size === "small").length;
    return chartMessage("Feature sizes", ["big", "small"], [big, small]);
  }
  if (component === "MermaidDiagram") {
    const table = readTransitions(request.transitionsFile);
    const moves = await movesFor(request, catalog, features);
    const diagram = stateDiagram(legalMoves(moves, table), table);
    if (diagram === undefined) throw new Error("Fix: nothing changed state in the last 7 days.");
    return diagramMessage("Last week's work", diagram.source, diagram.states);
  }
  throw new Error("Fix: the catalog component has no answer.");
}

function legalMoves(moves: readonly FeatureMove[], table: TransitionTable): FeatureMove[] {
  return moves.filter((move) => table.edges.some((edge) => edge.from === move.from && edge.to === move.to));
}

function itemOf(feature: Feature): { id: string; label: string } {
  return { id: feature.id, label: plain(feature.summary, feature.id) };
}

function detailTable(feature: Feature): unknown[] {
  return tableMessage(plain(feature.summary, feature.id), ["field", "value"], [
    { id: "identifier", cells: ["identifier", feature.id] },
    { id: "team", cells: ["team", feature.team] },
    { id: "state", cells: ["state", feature.state] },
    { id: "size", cells: ["size", feature.size] },
    { id: "checks", cells: ["checks", String(feature.checks)] },
  ]);
}

function pullTable(pull: PullRequest): unknown[] {
  return tableMessage(`Pull request ${pull.number}`, ["field", "value"], [
    { id: "number", cells: ["number", pull.number] },
    { id: "title", cells: ["title", plain(pull.title, pull.number)] },
    { id: "url", cells: ["url", plain(pull.url, pull.number)] },
    { id: "merged", cells: ["merged", plain(pull.merged, pull.number)] },
  ]);
}

async function pullsFor(request: AnswerRequest): Promise<readonly PullRequest[]> {
  return mergedPullRequests({
    repository: request.repository,
    token: request.token,
    tokenEnv: request.tokenEnv,
    fixtures: request.fixtures,
    fixtureFile: join(fixtureRoot(), "merged-prs.json"),
  });
}

async function movesFor(request: AnswerRequest, catalog: IntentCatalog, features: readonly Feature[]): Promise<readonly FeatureMove[]> {
  return windowMoves(features, request.appRoot, request.team, request.now, catalog.windowDays, request.fixtures);
}

function specsRoot(request: AnswerRequest): string {
  return request.fixtures ? join(fixtureRoot(), "work") : join(request.appRoot, "specs");
}

function deliver(intent: string, component: string, messages: unknown[]): ChatResult {
  if (!validateCatalog(messages)) return reject(422, "The answer did not match the catalog.");
  return { status: 200, body: { intent, component, messages } };
}

function reject(status: number, error: string): ChatResult {
  return { status, body: { error } };
}

function textOf(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null || !("text" in body)) return undefined;
  const text = (body as { text?: unknown }).text;
  return typeof text === "string" ? text : undefined;
}

function actionOf(body: unknown): { name: string; context: Record<string, string> } | undefined {
  if (typeof body !== "object" || body === null || !("action" in body)) return undefined;
  const action = (body as { action?: unknown }).action;
  if (typeof action !== "object" || action === null) return undefined;
  const record = action as Record<string, unknown>;
  if (typeof record.name !== "string") return undefined;
  const context: Record<string, string> = {};
  if (typeof record.context === "object" && record.context !== null && !Array.isArray(record.context)) {
    for (const [key, value] of Object.entries(record.context)) {
      if (typeof value === "string") context[key] = value;
    }
  }
  return { name: record.name, context };
}

function publicError(error: unknown, token: string): string {
  const message = error instanceof Error ? error.message : "";
  if (!message.startsWith("Fix: ") || message.length > 200 || /[<>]/.test(message)) return "The answer could not be built.";
  if (token !== "" && message.includes(token)) return "The answer could not be built.";
  return message;
}

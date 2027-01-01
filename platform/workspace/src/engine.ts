import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import type { CustomBot, TeamStore, VisualBlock } from "../../team-store/src/index.ts";
import {
  memoryNodeKeyFromText,
  openWorkspaceMemory,
  type MemoryNode,
  type WorkspaceMemory,
} from "../../team-store/src/workspace-memory.ts";
import { defaultBotsFor, knownBotIds, slugBotId } from "./bots.ts";
import { checkoutPath, loadWorkspaceTargetRepos } from "./config.ts";
import { acceptancePlanFromStoredPlan } from "./acceptance-ids.ts";
import { markDeliveryMerged, normalizeGoal, overlappingDeliveryProblem, readDeliveryGoals, recordOpenDelivery } from "./delivery-overlap.ts";
import { captureDeliveryProof, proofProblems, readProofRecord, writeProofRecord } from "./delivery-proof.ts";
import { recordLoopHealthOutcome, recordLoopHealthProof } from "./loop-health.ts";
import { loadProductPolicyFile } from "./policy.ts";
import { customBotCard, deployCard, handoffCard, handoffTargetCard, planCard, steppedCard } from "./cards.ts";
import { changedSinceSnapshot, checkoutFileSnapshot, extractJsonObject } from "./generate.ts";
import {
  completeFulfilledRequests,
  listScopeRepoFiles,
  pendingIncomingRequests,
  dependenciesFrom,
  incomingRequestText,
  loadTeamScope,
  ownedPageNavCandidates,
  outgoingRequestText,
  planningDependencies,
  recordSharedDependencies,
  scopePlanOptions,
  scopePrompt,
  surfaceIncomingRequests,
  UNOWNED_ROUTE_FAILURE,
} from "./cross-team-dependency.ts";
import { createHandoffIssue, featureRequirementTurns, isConversationalTurn, mergePullRequest, runEngineer, runQualityAssurance, closeDeliveryWithRecordedReason, legacyPullRequestState } from "./delivery.ts";
import { buildCustomerFlowGraph, buildFlowGraph, customerFlowMermaid } from "./graph.ts";
import { acceptanceCriteria, classifyIntent, proposeCustomBot, type IntentPrior } from "./intent.ts";
import {
  charterCard,
  charterMemoryHints,
  charterQaActive,
  charterQaDeferred,
  deferCharterSlot,
  inferCharterFromMessage,
  inferCharterFromRepo,
  parseCharterUpdate,
  pendingCharterSlots,
  writeCharterSlot,
  CHARTER_SLOTS,
} from "./charter.ts";
import { refreshRepoMemory } from "./memory-refresh.ts";
import { draftEngineeringBrief, testRunnerGuidance, type EngineeringBrief } from "./planning.ts";
import { formatRepoIndex, indexRepository } from "./repo-index.ts";
import { resolveStackAdapter } from "./adapters/index.ts";
import { apiContractPrompt } from "./api-contract.ts";
import { productCheckoutPath } from "./generate-products.ts";
import {
  loadProductWorkspace,
  productsForTeam,
  requestWithoutCharter,
  resolvePlanTarget,
  selectDeliveryRepos,
} from "./product-config.ts";
import { completeOrFallback } from "./provider.ts";
import {
  customBotSchema,
  optionCardSchema,
  type FlowGraph,
  type OptionCard,
  type TargetRepo,
} from "./schema.ts";

export type EngineContext = {
  readonly team: string;
  readonly store: TeamStore;
  readonly targetRepos: readonly TargetRepo[];
  readonly teams?: readonly string[];
  readonly targetRoot?: string;
  readonly qaUrls?: readonly string[];
  readonly provider?: ModelProvider;
  readonly engineerProvider?: ModelProvider;
  readonly actor?: string;
  readonly onProgress?: () => void;
  readonly configRoot?: string;
  readonly dataDir?: string;
  readonly memory?: WorkspaceMemory;
};

export type TurnResult = {
  readonly messages: ReturnType<TeamStore["listMessages"]>;
  readonly snapshot: WorkspaceSnapshot;
};

export type WorkspaceSnapshot = {
  readonly team: string;
  readonly bots: ReturnType<TeamStore["listBots"]>;
  readonly defaultBots: readonly CustomBot[];
  readonly messages: ReturnType<TeamStore["listMessages"]>;
  readonly tasks: ReturnType<TeamStore["listTasks"]>;
  readonly memory: ReturnType<TeamStore["listMemory"]>;
  readonly workspaceMemory: {
    readonly nodes: readonly MemoryNode[];
    readonly total: number;
  };
  readonly handoffs: ReturnType<TeamStore["listHandoffs"]>;
  readonly approvals: ReturnType<TeamStore["listApprovals"]>;
  readonly usage: { readonly units: number; readonly turns: number };
  readonly graph: FlowGraph;
  readonly graphState: { collapsed: readonly string[]; hiddenConnections: readonly string[] };
  readonly targetRepos: readonly TargetRepo[];
};

function cardId(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

function blocks(...items: VisualBlock[]): VisualBlock[] {
  return items.map((item) => ({ kind: item.kind, payload: item.payload ?? null }));
}

function spendBlock(store: TeamStore): VisualBlock {
  const usage = store.listUsage();
  const units = usage.reduce((sum, item) => sum + item.units, 0);
  return { kind: "spend", payload: { units, turns: usage.length, cap: 1000 } };
}

function teamDefaultBots(ctx?: EngineContext): readonly CustomBot[] {
  const root = ctx?.configRoot ?? ctx?.targetRoot;
  if (root === undefined) return defaultBotsFor({ complianceSre: true });
  return defaultBotsFor({ complianceSre: loadProductPolicyFile(root).complianceSre });
}

export function ensureDefaultBots(store: TeamStore, ctx?: EngineContext): void {
  const existing = new Set(store.listBots().map((bot) => bot.id));
  for (const bot of teamDefaultBots(ctx)) {
    if (!existing.has(bot.id)) store.upsertBot(bot);
  }
}

function completedFeature(ctx: EngineContext): { title: string } | undefined {
  return ctx.store
    .listTasks()
    .filter((task) => task.qaVerdict === "pass" || task.status === "qa-passed" || task.status === "deployed")
    .at(-1);
}

export function currentGraph(ctx: EngineContext, changedPaths: readonly string[] = []): FlowGraph {
  const saved = ctx.store.loadGraphState();
  const completed = completedFeature(ctx);
  const graph =
    completed === undefined
      ? buildFlowGraph({
          team: ctx.team,
          targetRepos: ctx.targetRepos,
          handoffs: ctx.store.listHandoffs(),
          changedPaths,
          ...(ctx.targetRoot === undefined ? {} : { targetRoot: ctx.targetRoot }),
        })
      : buildCustomerFlowGraph({
          team: ctx.team,
          targetRepos: ctx.targetRepos,
          title: completed.title,
          handoffs: ctx.store.listHandoffs(),
          ...(ctx.targetRoot === undefined ? {} : { targetRoot: ctx.targetRoot }),
        });
  ctx.store.saveGraphState({
    collapsed: saved?.collapsed ?? [],
    hiddenConnections: saved?.hiddenConnections ?? [],
    graph,
  });
  return graph;
}

export function memoryDataDir(ctx: EngineContext): string {
  if (ctx.dataDir !== undefined && ctx.dataDir !== "") return ctx.dataDir;
  return dirname(dirname(dirname(ctx.store.file)));
}

export function withWorkspaceMemory<T>(ctx: EngineContext, run: (memory: WorkspaceMemory) => T): T {
  if (ctx.memory !== undefined) return run(ctx.memory);
  const memory = openWorkspaceMemory({ dataDir: memoryDataDir(ctx) });
  try {
    return run(memory);
  } finally {
    memory.close();
  }
}

export function rememberWorkspaceFact(ctx: EngineContext, text: string, sourceRef: string): void {
  withWorkspaceMemory(ctx, (memory) => {
    memory.writeFact({
      nodeKey: memoryNodeKeyFromText(text),
      type: "Decision",
      title: text.slice(0, 120),
      content: text,
      team: ctx.team,
      sourceRef,
    });
  });
}

function configuredRepos(ctx: EngineContext): readonly TargetRepo[] {
  if (ctx.configRoot === undefined || ctx.configRoot === "") return ctx.targetRepos;
  const loaded = loadWorkspaceTargetRepos(ctx.configRoot);
  return loaded.length === 0 ? ctx.targetRepos : loaded;
}

function existingDirectory(path: string | undefined): path is string {
  if (path === undefined || path === "") return false;
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function productRoots(ctx: EngineContext): string[] {
  const roots: string[] = [];
  if (existingDirectory(ctx.targetRoot)) roots.push(ctx.targetRoot);
  const configRoot = ctx.configRoot ?? ctx.targetRoot;
  if (configRoot !== undefined) {
    const workspace = loadProductWorkspace(configRoot);
    for (const product of productsForTeam(workspace, ctx.team)) {
      const local = productCheckoutPath(configRoot, product);
      if (existingDirectory(local)) roots.push(local);
    }
  }
  const dataDir = memoryDataDir(ctx);
  for (const repo of ctx.targetRepos) {
    const checkout = checkoutPath(join(dataDir, "teams", ctx.team), repo);
    if (existingDirectory(checkout)) roots.push(checkout);
  }
  return [...new Set(roots)];
}

function memoryPromptLines(ctx: EngineContext, text: string): string {
  return withWorkspaceMemory(ctx, (memory) => {
    refreshRepoMemory(memory, {
      team: ctx.team,
      targetRepos: ctx.targetRepos,
      configuredRepos: configuredRepos(ctx),
      targetRoots: productRoots(ctx),
      ...(ctx.targetRoot === undefined ? {} : { targetRoot: ctx.targetRoot }),
    });
    let facts = memory.activeContext({ team: ctx.team, query: text, limit: 12 });
    if (facts.length === 0) facts = memory.activeContext({ team: ctx.team, limit: 12 });
    const contracts = apiContractPrompt(memory);
    if (facts.length === 0) return ["Active workspace memory: none", contracts].join("\n");
    return ["Active workspace memory:", ...facts.map((node) => `- [${node.type}] ${node.title}: ${node.content}`), contracts].join("\n");
  });
}

export function snapshot(ctx: EngineContext, bot?: string): WorkspaceSnapshot {
  ensureDefaultBots(ctx.store, ctx);
  const usage = ctx.store.listUsage();
  const saved = ctx.store.loadGraphState();
  const workspaceMemory = withWorkspaceMemory(ctx, (memory) => {
    refreshRepoMemory(memory, {
      team: ctx.team,
      targetRepos: ctx.targetRepos,
      configuredRepos: configuredRepos(ctx),
      targetRoots: productRoots(ctx),
      ...(ctx.targetRoot === undefined ? {} : { targetRoot: ctx.targetRoot }),
    });
    const listed = memory.listNodes({ status: "active", page: 1, pageSize: 100 });
    return { nodes: listed.items, total: listed.total };
  });
  return {
    team: ctx.team,
    bots: ctx.store.listBots(),
    defaultBots: teamDefaultBots(ctx),
    messages: ctx.store.listMessages(bot),
    tasks: ctx.store.listTasks(),
    memory: ctx.store.listMemory(),
    workspaceMemory,
    handoffs: ctx.store.listHandoffs(),
    approvals: ctx.store.listApprovals(),
    usage: { units: usage.reduce((sum, item) => sum + item.units, 0), turns: usage.length },
    graph: currentGraph(ctx),
    graphState: {
      collapsed: saved?.collapsed ?? [],
      hiddenConnections: saved?.hiddenConnections ?? [],
    },
    targetRepos: ctx.targetRepos,
  };
}

function assertBot(ctx: EngineContext, bot: string): void {
  ensureDefaultBots(ctx.store, ctx);
  const defaults = teamDefaultBots(ctx);
  if (bot === "compliance-sre" && !defaults.some((item) => item.id === "compliance-sre")) {
    throw new Error("Fix: that bot is not in this team.");
  }
  if (!knownBotIds(ctx.store.listBots()).includes(bot) && !defaults.some((item) => item.id === bot)) {
    throw new Error("Fix: that bot is not in this team.");
  }
}

function reply(
  ctx: EngineContext,
  bot: string,
  text: string,
  visual: VisualBlock[],
): void {
  ctx.store.appendMessage({ bot, role: "assistant", text, blocks: visual });
  ctx.onProgress?.();
}

function configuredTeams(ctx: EngineContext): readonly string[] {
  return ctx.teams ?? [];
}

function historyText(ctx: EngineContext, bot: string): string {
  return ctx.store
    .listMessages(bot)
    .slice(-12)
    .map((item) => `${item.role}: ${item.text}`)
    .join("\n");
}

function priorTurn(ctx: EngineContext, bot: string): IntentPrior {
  const messages = ctx.store.listMessages(bot);
  const priorAssistant = [...messages].reverse().find((item) => item.role === "assistant")?.text;
  const priorUser = messages.filter((item) => item.role === "user").at(-2)?.text;
  const prior: { priorUser?: string; priorAssistant?: string } = {};
  if (priorUser !== undefined) prior.priorUser = priorUser;
  if (priorAssistant !== undefined) prior.priorAssistant = priorAssistant;
  return prior;
}

function selectionText(ctx: EngineContext, bot: string, text: string): string {
  const prior = ctx.store
    .listMessages(bot)
    .filter((item) => item.role === "user")
    .map((item) => requestWithoutCharter(item.text));
  const current = requestWithoutCharter(text);
  const ordered = [...prior.filter((item) => item !== current), current].reverse();
  for (const item of ordered) {
    if (item.trim() === "") continue;
    const picked = selectDeliveryRepos(item, ctx.targetRepos);
    if (picked.length === 1 || (picked.length > 0 && picked.length < ctx.targetRepos.length)) return item;
  }
  return current === "" ? ordered.join("\n") : current;
}

function planningRepos(ctx: EngineContext, bot: string, text: string) {
  return selectDeliveryRepos(selectionText(ctx, bot, text), ctx.targetRepos);
}

function planTargetFields(ctx: EngineContext, request: string): { targetProductId?: string; targetRepo?: string } {
  const target = resolvePlanTarget(request, ctx.targetRepos);
  return {
    ...(target.targetProductId === undefined ? {} : { targetProductId: target.targetProductId }),
    ...(target.targetRepo === undefined ? {} : { targetRepo: target.targetRepo }),
  };
}

function persistedDeliveryRepos(
  ctx: EngineContext,
  card: OptionCard | undefined,
  humanGoal: string,
): TargetRepo[] {
  const productId = typeof card?.context?.targetProductId === "string" ? card.context.targetProductId : "";
  const repoUrl = typeof card?.context?.targetRepo === "string" ? card.context.targetRepo : "";
  if (productId !== "" || repoUrl !== "") {
    const matched = ctx.targetRepos.filter(
      (repo) => (productId !== "" && repo.name === productId) || (repoUrl !== "" && repo.repo === repoUrl),
    );
    if (matched.length > 0) return matched;
  }
  return selectDeliveryRepos(requestWithoutCharter(humanGoal), ctx.targetRepos);
}

function planningRoot(ctx: EngineContext, repos: readonly { readonly path?: string | undefined; readonly name: string }[]): string | undefined {
  const configRoot = ctx.configRoot ?? ctx.targetRoot;
  if (configRoot !== undefined) {
    for (const repo of repos) {
      if (repo.path === undefined || repo.path === "") continue;
      const local = join(configRoot, repo.path);
      if (existsSync(local)) return local;
    }
  }
  return ctx.targetRoot;
}

const GITHUB_DELIVERY_URL = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:issues|pull)\/\d+/gi;
const FABRICATED_DELIVERY =
  /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:issues|pull)\/\d+|\bthe issue is created at\b|\b(?:issue|pull request) (?:is|was) created\b/i;

function honestPlanPrompt(): string {
  return "No GitHub issue exists yet. Approve the grounded plan so Trio can create the issue.";
}

function guardChatReply(text: string): string {
  if (!FABRICATED_DELIVERY.test(text)) return text;
  const cleaned = text.replace(GITHUB_DELIVERY_URL, "").replace(/\bthe issue is created at\b[:\s]*/gi, "").trim();
  if (cleaned === "" || FABRICATED_DELIVERY.test(cleaned)) return honestPlanPrompt();
  return `${cleaned} ${honestPlanPrompt()}`.trim();
}

export const CHAT_MAX_TOKENS = 4096;

function qaPromptLines(ctx: EngineContext): string {
  const stacks = [...new Set(ctx.targetRepos.map((repo) => resolveStackAdapter(repo.stack).id))];
  const lines = stacks.flatMap((stack) => [...resolveStackAdapter(stack).qaInstructions()]);
  if (lines.length === 0) {
    return "Verify the product against the configured stack gates, live API contracts, and the UI/UX quality bar: hierarchy, short copy, one primary action, and no overflow at 360px, 390px, or 1280px.";
  }
  return ["Verify the product against the configured stack gates and live API contracts.", ...lines].join("\n");
}

function chatPrompt(ctx: EngineContext, bot: string, text: string): string {
  const repos = ctx.targetRepos.map((repo) => `${repo.name}=${repo.repo}@${repo.defaultBranch}`).join(", ");
  const chief = bot === "chief-of-staff";
  return [
    `You are the ${bot} bot for the ${ctx.team} team.`,
    `Configured teams: ${(configuredTeams(ctx).join(", ") || ctx.team)}`,
    `Target repositories: ${repos || "none"}`,
    (() => {
      const root = planningRoot(ctx, planningRepos(ctx, bot, text));
      if (root === undefined) return "Repository index: none";
      const indexed = indexRepository(root);
      const runner = testRunnerGuidance(indexed.testScript);
      return [
        `Repository index:\n${formatRepoIndex(indexed)}`,
        ...(runner === undefined ? [] : [runner]),
      ].join("\n");
    })(),
    memoryPromptLines(ctx, text),
    bot === "quality-assurance" ? qaPromptLines(ctx) : "",
    chief
      ? "Never claim a GitHub issue or pull request was created, and never invent a https://github.com issue or pull URL. Trio creates those only after a human approves a grounded plan."
      : "",
    chief
      ? "Return only JSON with keys reply, diagram, and options. options items use id, label, and detail."
      : "Reply in plain English. When a decision is useful, include ranked options with the recommended choice at rank 1.",
    chief
      ? "reply is 2-3 concise sentences. diagram is a compact 4-8 node Mermaid flowchart starting with Customer. Each option detail is 1-2 short plain-English sentences under 180 characters. Put the most complete option that fulfills the user request at rank 1. Never rank a stripped-down Minimal MVP or no-backend option first when the user asked for a full product."
      : "If a diagram helps, include a mermaid flowchart.",
    chief ? "Keep the JSON compact so the full object completes well inside the output token budget." : "Prefer JSON with keys reply, diagram, and options. options items use id, label, and detail.",
    chief ? scopePrompt(loadTeamScope(ctx.team, scopeRoots(ctx))) : "",
    chief ? outgoingRequestText(pendingIncomingRequests(memoryDataDir(ctx), ctx.team).filter((item) => item.sourceTeam === ctx.team)) : "",
    chief && pendingIncomingRequests(memoryDataDir(ctx), ctx.team).length > 0
      ? "Open cross-team requests for this team:\n" + pendingIncomingRequests(memoryDataDir(ctx), ctx.team).map((item) => item.message).join("\n")
      : "",
    "Conversation:",
    historyText(ctx, bot),
    `User: ${text}`,
  ].join("\n");
}

export type ModelChat = {
  readonly reply: string;
  readonly diagram?: string;
  readonly options?: readonly { id: string; label: string; detail?: string; paths?: readonly string[] }[];
};

function optionFromUnknown(item: unknown): { id: string; label: string; detail?: string; paths?: readonly string[] } | undefined {
  if (typeof item !== "object" || item === null) return undefined;
  const option = item as { id?: unknown; label?: unknown; detail?: unknown; paths?: unknown };
  if (typeof option.id !== "string" || typeof option.label !== "string") return undefined;
  const paths = Array.isArray(option.paths) ? option.paths.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "") : [];
  return {
    id: option.id,
    label: option.label,
    ...(typeof option.detail === "string" ? { detail: option.detail } : {}),
    ...(paths.length > 0 ? { paths } : {}),
  };
}

function chatFromRecord(parsed: unknown): ModelChat | undefined {
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const record = parsed as { reply?: unknown; diagram?: unknown; options?: unknown };
  if (typeof record.reply !== "string" || record.reply.trim() === "") return undefined;
  const diagram = typeof record.diagram === "string" && record.diagram.trim() !== "" ? record.diagram.trim() : undefined;
  const options = Array.isArray(record.options) ? record.options.flatMap((item) => {
    const option = optionFromUnknown(item);
    return option === undefined ? [] : [option];
  }) : undefined;
  return {
    reply: record.reply.trim(),
    ...(diagram === undefined ? {} : { diagram }),
    ...(options === undefined || options.length === 0 ? {} : { options }),
  };
}

function looksLikeRawJson(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.startsWith("```") || trimmed.startsWith("{") || /```json/i.test(trimmed);
}

function unescapeJsonFragment(value: string): string {
  try {
    return JSON.parse(`"${value}"`) as string;
  } catch {
    return value.replaceAll("\\n", "\n").replaceAll('\\"', '"').replaceAll("\\\\", "\\");
  }
}

function extractJsonStringField(raw: string, key: string): string | undefined {
  const complete = new RegExp(`"${key}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`).exec(raw);
  if (complete?.[1] !== undefined) {
    const text = unescapeJsonFragment(complete[1]).trim();
    return text === "" ? undefined : text;
  }
  const marker = new RegExp(`"${key}"\\s*:\\s*"`).exec(raw);
  if (marker === null) return undefined;
  const start = marker.index + marker[0].length;
  let value = "";
  let escaped = false;
  for (let index = start; index < raw.length; index += 1) {
    const char = raw[index];
    if (escaped) {
      value += char;
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === '"') break;
    value += char;
  }
  const text = unescapeJsonFragment(value).trim();
  return text === "" ? undefined : text;
}

function sliceBalanced(text: string, start: number): string | undefined {
  if (text[start] !== "{") return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === "\\") {
        escaped = true;
        continue;
      }
      if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{") depth += 1;
    if (char === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return undefined;
}

function extractCompleteOptions(raw: string): { id: string; label: string; detail?: string; paths?: readonly string[] }[] {
  const marker = /"options"\s*:\s*\[/.exec(raw);
  if (marker === null) return [];
  const options: { id: string; label: string; detail?: string; paths?: readonly string[] }[] = [];
  let index = marker.index + marker[0].length;
  while (index < raw.length) {
    while (index < raw.length && /[\s,]/.test(raw[index] ?? "")) index += 1;
    if (raw[index] === "]" || raw[index] === undefined) break;
    if (raw[index] !== "{") break;
    const slice = sliceBalanced(raw, index);
    if (slice === undefined) break;
    try {
      const option = optionFromUnknown(JSON.parse(slice) as unknown);
      if (option !== undefined) options.push(option);
    } catch {
      break;
    }
    index += slice.length;
  }
  return options;
}

export function parseModelChat(raw: string): ModelChat {
  try {
    const parsed = chatFromRecord(extractJsonObject(raw));
    if (parsed !== undefined) return parsed;
  } catch {
    // Salvage a truncated or malformed object below.
  }
  const reply = extractJsonStringField(raw, "reply");
  const diagram = extractJsonStringField(raw, "diagram");
  const options = extractCompleteOptions(raw);
  if (reply !== undefined) {
    return {
      reply,
      ...(diagram === undefined ? {} : { diagram }),
      ...(options.length === 0 ? {} : { options }),
    };
  }
  if (looksLikeRawJson(raw)) {
    return { reply: "I could not finish that reply. Ask again in chat." };
  }
  return { reply: raw };
}

export function stripMermaidFences(diagram: string): string {
  let value = diagram.trim();
  for (;;) {
    const next = value
      .replace(/^```(?:mermaid)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();
    if (next === value) return value;
    value = next;
  }
}

function stripPlanProse(replyText: string): string {
  return replyText
    .replace(/\n*Ranked plans:\s*(?:\n\s*\d+\.\s+[^\n]+)+/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function withDiagram(text: string, modeled: ModelChat | undefined): string {
  const diagram = modeled?.diagram === undefined ? "" : stripMermaidFences(modeled.diagram);
  if (diagram === "") return text;
  if (text.includes("```mermaid") || text.includes(diagram)) return text;
  return `${text}\n\n\`\`\`mermaid\n${diagram}\n\`\`\``.trim();
}

function optionFitScore(
  option: { id: string; label: string; detail?: string },
  request: string,
): number {
  const text = `${option.id} ${option.label} ${option.detail ?? ""}`.toLowerCase();
  const asked = request.toLowerCase();
  let score = 0;
  if (/\b(minimal|mvp|no backend|without backend|static only|stripped)\b/.test(text)) score -= 50;
  if (/\b(full|complete|backend|api|dockerfile|health)\b/.test(text)) score += 20;
  for (const word of asked.split(/[^a-z0-9]+/).filter((item) => item.length > 3)) {
    if (text.includes(word)) score += 2;
  }
  if (option.id === "approve-build") score += 10;
  return score;
}

export function rankPlanOptions<T extends { id: string; label: string; detail?: string; paths?: readonly string[] }>(
  options: readonly T[],
  request: string,
): T[] {
  return [...options].sort((left, right) => optionFitScore(right, request) - optionFitScore(left, request));
}

function renderModeledReply(modeled: ModelChat | undefined, fallback: string, cardsShown: boolean): string {
  if (modeled === undefined || modeled.reply === "") return withDiagram(fallback, modeled);
  const prose = cardsShown ? stripPlanProse(modeled.reply) : modeled.reply;
  return withDiagram(prose, modeled);
}

function rankedOptions(
  items: readonly { id: string; label: string; detail?: string; paths?: readonly string[] }[],
): OptionCard["options"] {
  return items.map((item, index) => ({
    id: item.id,
    label: item.label,
    rank: index + 1,
    recommended: index === 0,
    ...(item.detail === undefined ? {} : { detail: item.detail }),
    ...(item.paths === undefined || item.paths.length === 0 ? {} : { paths: [...item.paths] }),
  }));
}

function specificationRequest(ctx: EngineContext, bot: string, current: string): string {
  if (!isConversationalTurn(current)) return current;
  const prior = ctx.store
    .listMessages(bot)
    .filter((item) => item.role === "user")
    .map((item) => item.text)
    .filter((text) => text !== current);
  const recovered = featureRequirementTurns(prior);
  return recovered === "" ? current : recovered;
}

function currentBrief(ctx: EngineContext, request: string, selection = request): EngineeringBrief {
  const repos = selectDeliveryRepos(requestWithoutCharter(selection), ctx.targetRepos);
  const root = planningRoot(ctx, repos);
  return withWorkspaceMemory(ctx, (memory) => {
    refreshRepoMemory(memory, {
      team: ctx.team,
      targetRepos: repos,
      configuredRepos: configuredRepos(ctx),
      ...(root === undefined ? {} : { targetRoot: root }),
    });
    return draftEngineeringBrief({
      request,
      index: indexRepository(root),
      memory: charterMemoryHints(memory),
    });
  });
}

function replyPlan(
  ctx: EngineContext,
  request: string,
  brief: EngineeringBrief,
  card: OptionCard,
  text: string,
): void {
  reply(
    ctx,
    "chief-of-staff",
    text,
    blocks(
      {
        kind: "plan",
        payload: {
          request,
          humanGoal: brief.humanGoal,
          engineeringBrief: brief.briefText,
          files: brief.files,
          contracts: brief.contracts,
          criteria: brief.criteria,
          ...(typeof card.context?.targetProductId === "string" ? { targetProductId: card.context.targetProductId } : {}),
          ...(typeof card.context?.targetRepo === "string" ? { targetRepo: card.context.targetRepo } : {}),
        },
      },
      { kind: "option-card", payload: card },
    ),
  );
}

function proposalPlanRequest(
  ctx: EngineContext,
  card: OptionCard,
  option: OptionCard["options"][number] | undefined,
): string {
  const prior = ctx.store
    .listMessages("chief-of-staff")
    .filter((message) => message.role === "user")
    .map((message) => message.text)
    .slice(-4)
    .join(" ");
  const chosen = option === undefined ? card.title : `${option.label}${option.detail === undefined ? "" : ` ${option.detail}`}`;
  return `${prior} ${chosen}`.trim().slice(0, 4000);
}

function tailoredPlanCard(
  cardId: string,
  request: string,
  criteria: readonly string[],
  chat: ModelChat | undefined,
  brief?: EngineeringBrief,
  target: { targetProductId?: string; targetRepo?: string } = {},
): OptionCard {
  const base = planCard(cardId, request, brief?.criteria ?? criteria, {
    ...(brief === undefined ? {} : { engineeringBrief: brief.briefText, files: brief.files, contracts: brief.contracts, acceptance: brief.acceptance }),
    ...target,
  });
  if (chat?.options === undefined) return base;
  const ranked = rankPlanOptions(chat.options, request);
  const ids = ranked.map((option) => option.id);
  if (ids.includes("approve-build") && ids.includes("adjust-scope") && ids.includes("hold")) {
    const approve = ranked.find((option) => option.id === "approve-build");
    const rest = ranked.filter((option) => option.id !== "approve-build");
    return { ...base, options: rankedOptions(approve === undefined ? ranked : [approve, ...rest]) };
  }
  if (ranked.length === 0) return base;
  return { ...base, options: rankedOptions(ranked) };
}

function planOption(
  card: OptionCard,
  chosen: string,
): OptionCard["options"][number] | undefined {
  return card.options.find((option) => option.id === chosen);
}

function isPlanHold(chosen: string, option: OptionCard["options"][number] | undefined): boolean {
  const id = chosen.toLowerCase();
  if (id === "hold" || id === "hold-release" || id.startsWith("hold-") || id === "cancel" || id.startsWith("cancel-")) {
    return true;
  }
  const label = (option?.label ?? "").toLowerCase();
  return /^(hold|cancel|not now)\b/.test(label) || /\bhold for now\b/.test(label);
}

function isPlanAdjust(chosen: string, option: OptionCard["options"][number] | undefined): boolean {
  const id = chosen.toLowerCase();
  if (id === "adjust-scope" || id === "adjust" || id.startsWith("adjust-")) return true;
  return /\badjust scope\b/.test((option?.label ?? "").toLowerCase());
}

function isPlanBuild(chosen: string, option: OptionCard["options"][number] | undefined): boolean {
  if (chosen === "approve-build") return true;
  if (option === undefined) return false;
  return !isPlanHold(chosen, option) && !isPlanAdjust(chosen, option);
}

function planDeliveryRequest(
  card: OptionCard,
  option: OptionCard["options"][number] | undefined,
): { humanGoal: string; brief: string; taskTitle: string; card: OptionCard } {
  const original = typeof card.context?.humanGoal === "string"
    ? card.context.humanGoal
    : typeof card.context?.request === "string"
      ? card.context.request
      : "Approved plan";
  const planned = typeof card.context?.engineeringBrief === "string" && card.context.engineeringBrief.trim() !== ""
    ? card.context.engineeringBrief
    : original;
  if (option === undefined || option.id === "approve-build") {
    return { humanGoal: original, brief: planned, taskTitle: original, card };
  }
  const detail = option.detail === undefined || option.detail.trim() === "" ? "" : ` ${option.detail.trim()}`;
  const chosen = `${original}. ${option.label}${detail}`.slice(0, 4000);
  return { humanGoal: original, brief: `${planned}. ${option.label}${detail}`.slice(0, 4000), taskTitle: chosen, card };
}

function pendingCharterCard(ctx: EngineContext): OptionCard | undefined {
  for (const message of ctx.store.listMessages("chief-of-staff").slice().reverse()) {
    if (message.role === "user") continue;
    for (const block of message.blocks) {
      if (block.kind !== "option-card") continue;
      const parsed = optionCardSchema.safeParse(block.payload);
      if (parsed.success && parsed.data.purpose === "charter") return parsed.data;
      return undefined;
    }
    return undefined;
  }
  return undefined;
}

function askCharterQuestion(ctx: EngineContext, pendingRequest?: string): boolean {
  return withWorkspaceMemory(ctx, (memory) => {
    inferCharterFromRepo(memory, ctx.team, indexRepository(ctx.targetRoot));
    if (!charterQaActive(memory) && pendingCharterSlots(memory).length === 0) return false;
    if (charterQaDeferred(memory) && pendingRequest !== undefined) return false;
    const next = pendingCharterSlots(memory)[0];
    if (next === undefined) return false;
    const card = charterCard(cardId("charter"), next, pendingRequest);
    reply(
      ctx,
      "chief-of-staff",
      next.question,
      blocks({ kind: "option-card", payload: card }, spendBlock(ctx.store)),
    );
    return true;
  });
}

function finishCharterTurn(ctx: EngineContext, pendingRequest?: string): void {
  const featurePending = pendingRequest !== undefined && pendingRequest !== "";
  if (featurePending || !askCharterQuestion(ctx, pendingRequest)) {
    if (pendingRequest !== undefined && pendingRequest !== "") {
      const selection = selectionText(ctx, "chief-of-staff", pendingRequest);
      const brief = currentBrief(ctx, pendingRequest, selection);
      const scoped = scopePlanCard(ctx, tailoredPlanCard(cardId("plan"), pendingRequest, brief.criteria, undefined, brief, planTargetFields(ctx, selection)), pendingRequest);
      const next = scoped.card;
      replyPlan(ctx, pendingRequest, brief, next, withScopeNotes("I drafted a short plan with acceptance criteria.", scoped.notes));
      return;
    }
    reply(ctx, "chief-of-staff", "Saved the workspace charter to shared memory.", blocks({ kind: "status", payload: { state: "charter-ready" } }));
  }
}

function applyCharterChat(ctx: EngineContext, text: string): boolean {
  const update = parseCharterUpdate(text);
  const inferred = inferCharterFromMessage(text);
  const pending = pendingCharterCard(ctx);
  const intent = classifyIntent(text, configuredTeams(ctx), priorTurn(ctx, "chief-of-staff"));
  const plainPending =
    pending !== undefined &&
    inferred.length === 0 &&
    intent.kind !== "remember" &&
    intent.kind !== "status" &&
    intent.kind !== "handoff" &&
    intent.kind !== "custom-bot" &&
    intent.kind !== "feature";
  if (update === undefined && inferred.length === 0 && !plainPending) return false;
  const slotKey = String(pending?.context?.slot ?? "");
  const pendingSlot = CHARTER_SLOTS.find((item) => item.nodeKey === slotKey);
  withWorkspaceMemory(ctx, (memory) => {
    for (const item of inferred) {
      writeCharterSlot(memory, { team: ctx.team, slot: item.slot, content: item.content, sourceRef: `chat:${ctx.team}` });
    }
    if (plainPending && pendingSlot !== undefined) {
      writeCharterSlot(memory, { team: ctx.team, slot: pendingSlot, content: text, sourceRef: `chat:${ctx.team}` });
    }
  });
  const savedTitle = update?.slot.title ?? pendingSlot?.title ?? "charter fact";
  const held = typeof pending?.context?.pendingRequest === "string" ? pending.context.pendingRequest : undefined;
  if (plainPending || pending !== undefined) {
    finishCharterTurn(ctx, held);
    return true;
  }
  reply(
    ctx,
    "chief-of-staff",
    `Saved ${savedTitle} to shared workspace memory.`,
    blocks({ kind: "status", payload: { state: "charter-updated", slot: update?.slot.nodeKey ?? "" } }),
  );
  return true;
}

function deferCharterTurn(ctx: EngineContext, card: OptionCard): void {
  const slotKey = String(card.context?.slot ?? "");
  const slot = CHARTER_SLOTS.find((item) => item.nodeKey === slotKey);
  const pending = typeof card.context?.pendingRequest === "string" ? card.context.pendingRequest : undefined;
  if (slot !== undefined) {
    withWorkspaceMemory(ctx, (memory) => {
      deferCharterSlot(memory, ctx.team, slot);
    });
  }
  if (pending !== undefined && pending !== "") {
    const selection = selectionText(ctx, "chief-of-staff", pending);
    const brief = currentBrief(ctx, pending, selection);
    const next = scopePlanCard(ctx, tailoredPlanCard(cardId("plan"), pending, brief.criteria, undefined, brief, planTargetFields(ctx, selection)), pending).card;
    reply(
      ctx,
      "chief-of-staff",
      "Charter questions can wait. I drafted a short plan with acceptance criteria.",
      blocks(
        {
          kind: "plan",
          payload: {
            request: pending,
            humanGoal: brief.humanGoal,
            engineeringBrief: brief.briefText,
            files: brief.files,
            contracts: brief.contracts,
            criteria: brief.criteria,
            ...planTargetFields(ctx, selection),
          },
        },
        { kind: "option-card", payload: next },
      ),
    );
    return;
  }
  reply(
    ctx,
    "chief-of-staff",
    "Charter placeholders can be filled later in chat.",
    blocks({ kind: "status", payload: { state: "charter-deferred", slot: slotKey } }),
  );
}

function scopeRoots(ctx: EngineContext): string[] {
  const roots = [ctx.configRoot, ctx.targetRoot, ...productRoots(ctx)].filter(existingDirectory);
  return [...new Set(roots)];
}

function scopePlanCard(ctx: EngineContext, card: OptionCard, goal: string): { readonly card: OptionCard; readonly notes: readonly string[] } {
  const roots = scopeRoots(ctx);
  const scope = loadTeamScope(ctx.team, roots);
  if (scope.teams.length < 2) return { card, notes: [] };
  const checkoutRoots = productRoots(ctx);
  const listedFiles = listScopeRepoFiles(checkoutRoots.length > 0 ? checkoutRoots : [ctx.targetRoot]);
  const repoFiles = [...new Set([...listedFiles, ...ownedPageNavCandidates(scope)])].sort();
  const filtered = scopePlanOptions(scope, card.options, repoFiles);
  const requests = planningDependencies(scope, goal, repoFiles, filtered.outOfScopeByOwner);
  if (requests.length > 0) {
    recordSharedDependencies(memoryDataDir(ctx), requests);
  }
  const notes = [...filtered.dependencies];
  for (const item of requests) {
    if (!notes.some((note) => note.includes("team " + item.ownerTeam))) notes.push(item.message);
  }
  if (filtered.dependencies.length === 0) return { card, notes };
  let kept: { id: string; label: string; detail?: string; paths?: string[] }[] = filtered.kept.map((option) => ({
    id: option.id,
    label: option.label,
    ...(option.detail === undefined ? {} : { detail: option.detail }),
    ...(option.paths === undefined ? {} : { paths: [...option.paths] }),
  }));
  if (!kept.some((option) => !isPlanHold(option.id, { ...option, rank: 1, recommended: false }) && !isPlanAdjust(option.id, { ...option, rank: 1, recommended: false }))) {
    kept = [
      {
        id: "own-scope",
        label: "Build only team " + ctx.team + "'s owned paths",
        detail: "Plan and build only inside team " + ctx.team + "'s owned paths. Work owned by other teams is requested from them.",
      },
      ...kept,
    ];
  }
  return { card: { ...card, options: rankedOptions(kept) }, notes };
}

function withScopeNotes(text: string, notes: readonly string[]): string {
  return notes.length === 0 ? text : [text, ...notes].join("\n\n");
}

function surfaceIncoming(ctx: EngineContext): void {
  const incoming = surfaceIncomingRequests(memoryDataDir(ctx), ctx.team);
  if (incoming.length === 0) return;
  const request = incoming.map((item) => "Add the " + item.contract + " (requested by team " + item.sourceTeam + ").").join(" ");
  const brief = currentBrief(ctx, request, request);
  const card = planCard(cardId("plan"), request, brief.criteria, {
    engineeringBrief: brief.briefText,
    files: brief.files,
    contracts: brief.contracts,
    ...planTargetFields(ctx, request),
  });
  replyPlan(ctx, request, brief, card, incomingRequestText(ctx.team, incoming));
}

function reportOutgoing(ctx: EngineContext): void {
  const outgoing = dependenciesFrom(memoryDataDir(ctx), ctx.team);
  const previous = ctx.store
    .listMessages("chief-of-staff")
    .filter((message) => message.role === "assistant")
    .map((message) => message.text)
    .join("\n");
  const fresh = outgoing.filter((item) => !previous.includes(item.message));
  if (fresh.length === 0) return;
  reply(ctx, "chief-of-staff", outgoingRequestText(fresh), blocks({ kind: "status", payload: { state: "cross-team-request", dependencies: fresh } }));
}

function configRootProblem(ctx: EngineContext): string | undefined {
  const root = ctx.configRoot;
  if (root === undefined || root === "") return undefined;
  let present = false;
  try {
    present = statSync(root).isDirectory();
  } catch {
    present = false;
  }
  if (!present) {
    return "Fix: the configuration folder " + root + " is missing. Mount or restore the workspace configuration, which holds trio.config.yaml and config/teams/<team>/team.yaml, at that path, then send the message again.";
  }
  if (!existsSync(join(root, "trio.config.yaml")) && !existsSync(join(root, "config", "teams"))) {
    return "Fix: the configuration folder " + root + " is empty: it has no trio.config.yaml and no config/teams folder. Restore the workspace configuration there, then send the message again.";
  }
  return undefined;
}

export async function handleChat(ctx: EngineContext, bot: string, message: string): Promise<TurnResult> {
  const problem = configRootProblem(ctx);
  if (problem !== undefined) {
    try {
      ctx.store.appendMessage({ bot, role: "user", text: message.trim(), blocks: [] });
      reply(ctx, "chief-of-staff", problem, blocks({ kind: "status", payload: { state: "planning-failed" } }));
    } catch {
      return { messages: [], snapshot: minimalSnapshot(ctx, bot, problem) };
    }
    return turnOrMinimal(ctx, bot, problem);
  }
  const before = ctx.store.listMessages(bot).length;
  try {
    return await handleChatTurn(ctx, bot, message);
  } catch (error) {
    if (ctx.store.listMessages(bot).length <= before) throw error;
    const detail = error instanceof Error ? error.message : "";
    const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";
    const filesystem = /^(E[A-Z]+)$/.test(code) || /\b(ENOENT|EACCES|EROFS|EPERM|ENOTDIR|EEXIST)\b/.test(detail);
    const text = detail.startsWith("Fix:") && !filesystem
      ? detail
      : "Fix: the chief of staff could not finish planning this message because a workspace folder or file could not be read or written. Check that the team's data folder is writable and that its checkouts exist, then send the message again.";
    try {
      reply(ctx, "chief-of-staff", text, blocks({ kind: "status", payload: { state: "planning-failed" } }));
    } catch {
      return { messages: [], snapshot: minimalSnapshot(ctx, bot, text) };
    }
    return turnOrMinimal(ctx, bot, text);
  }
}

function attempt<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

function minimalSnapshot(ctx: EngineContext, bot: string, text: string): WorkspaceSnapshot {
  const messages = attempt(() => ctx.store.listMessages(bot), []);
  const replyMessage = {
    id: "planning-failed",
    bot: "chief-of-staff",
    role: "assistant" as const,
    text,
    blocks: [{ kind: "status", payload: { state: "planning-failed" } }],
    createdAt: new Date().toISOString(),
    archived: false,
  };
  return {
    team: ctx.team,
    bots: attempt(() => ctx.store.listBots(), []),
    defaultBots: attempt(() => teamDefaultBots(ctx), []),
    messages: messages.some((item) => item.role === "assistant" && item.text === text) ? messages : [...messages, replyMessage as (typeof messages)[number]],
    tasks: attempt(() => ctx.store.listTasks(), []),
    memory: attempt(() => ctx.store.listMemory(), []),
    workspaceMemory: { nodes: [], total: 0 },
    handoffs: attempt(() => ctx.store.listHandoffs(), []),
    approvals: attempt(() => ctx.store.listApprovals(), []),
    usage: { units: 0, turns: 0 },
    graph: { nodes: [], edges: [] } as unknown as WorkspaceSnapshot["graph"],
    graphState: { collapsed: [], hiddenConnections: [] },
    targetRepos: ctx.targetRepos,
  };
}

function turnOrMinimal(ctx: EngineContext, bot: string, text: string): TurnResult {
  try {
    return { messages: ctx.store.listMessages(bot), snapshot: snapshot(ctx, bot) };
  } catch {
    return { messages: minimalSnapshot(ctx, bot, text).messages, snapshot: minimalSnapshot(ctx, bot, text) };
  }
}

async function handleChatTurn(ctx: EngineContext, bot: string, message: string): Promise<TurnResult> {
  assertBot(ctx, bot);
  const text = message.trim();
  if (text === "") throw new Error("Fix: the message is empty.");
  ctx.store.appendMessage({ bot, role: "user", text, blocks: [] });

  const closeMatch = /^Close delivery pull request (\d+) with reason:\s*(.+)$/i.exec(text);
  if (closeMatch !== null && bot === "chief-of-staff") {
    const number = closeMatch[1] ?? "";
    const reason = (closeMatch[2] ?? "").trim();
    const teamDir = dirname(ctx.store.file);
    const matching = ctx.store.listTasks().filter((item) => (item.pullUrl ?? "").endsWith("/pull/" + number));
    const task = matching[0];
    const recorded = readDeliveryGoals(teamDir).find((item) => item.state === "open" && (item.pullUrl ?? "").endsWith("/pull/" + number));
    const pullUrl = task?.pullUrl ?? recorded?.pullUrl;
    const goal = task === undefined ? recorded?.goal : storedTaskGoal(teamDir, task);
    const result = pullUrl === undefined || pullUrl === ""
      ? { ok: false, detail: "Fix: no delivery matches pull request " + number + "." }
      : closeDeliveryWithRecordedReason({ teamDir, pullUrl, reason, ...(goal === undefined ? {} : { goal }) });
    if (result.ok) {
      for (const item of matching) {
        if (item.pullUrl === pullUrl) ctx.store.upsertTask({ ...item, status: "closed" });
      }
      recordLoopHealthOutcome(teamDir, "reverted", [reason]);
    }
    reply(ctx, bot, result.detail, blocks({ kind: "status", payload: { state: result.ok ? "closed" : "blocked" } }));
    return { messages: ctx.store.listMessages(bot), snapshot: snapshot(ctx, bot) };
  }

  if (bot === "compliance-sre") {
    const event = /\b(gate[- ]fail|release|deploy|alert|incident)\b/i.test(text);
    if (!event) {
      reply(
        ctx,
        bot,
        "Compliance and Site Reliability is dormant during feature work and wakes only on a deterministic tool failure, release, deploy, or live alert.",
        blocks({ kind: "status", payload: { state: "dormant", bot } }),
      );
      return { messages: ctx.store.listMessages(bot), snapshot: snapshot(ctx, bot) };
    }
  }

  ctx.store.recordUsage(bot, 1);

  if (bot === "chief-of-staff") {
    surfaceIncoming(ctx);
    if (applyCharterChat(ctx, text)) {
      return { messages: ctx.store.listMessages(bot), snapshot: snapshot(ctx, bot) };
    }
    const intentPreview = classifyIntent(text, configuredTeams(ctx), priorTurn(ctx, bot));
    const deferred = withWorkspaceMemory(ctx, (memory) => charterQaDeferred(memory));
    if (
      intentPreview.kind !== "remember" &&
      intentPreview.kind !== "status" &&
      intentPreview.kind !== "handoff" &&
      intentPreview.kind !== "custom-bot" &&
      !(intentPreview.kind === "feature" && deferred) &&
      askCharterQuestion(ctx, intentPreview.kind === "feature" ? intentPreview.request : undefined)
    ) {
      return { messages: ctx.store.listMessages(bot), snapshot: snapshot(ctx, bot) };
    }
  }

  const modeled =
    ctx.provider === undefined
      ? undefined
      : parseModelChat(await completeOrFallback(ctx.provider, chatPrompt(ctx, bot, text), "", CHAT_MAX_TOKENS));

  if (bot !== "chief-of-staff") {
    const fallback = `${bot} recorded the request and will report through this team's chat.`;
    const answer = renderModeledReply(modeled, fallback, false);
    reply(ctx, bot, answer, blocks({ kind: "status", payload: { state: "noted", bot } }, spendBlock(ctx.store)));
    return { messages: ctx.store.listMessages(bot), snapshot: snapshot(ctx, bot) };
  }

  const intent = classifyIntent(text, configuredTeams(ctx), priorTurn(ctx, bot));
  if (intent.kind === "remember") {
    ctx.store.remember(intent.text, "chief-of-staff");
    rememberWorkspaceFact(ctx, intent.text, `chat:${ctx.team}`);
    reply(
      ctx,
      bot,
      "Saved to team memory.",
      blocks({ kind: "status", payload: { state: "remembered", text: intent.text } }),
    );
  } else if (intent.kind === "status") {
    const tasks = ctx.store.listTasks();
    reply(
      ctx,
      bot,
      tasks.length === 0 ? "No tracked tasks yet." : `${tasks.length} tracked task(s).`,
      blocks(
        { kind: "status", payload: { state: "status", tasks } },
        spendBlock(ctx.store),
        { kind: "flow-preview", payload: currentGraph(ctx) },
      ),
    );
  } else if (intent.kind === "custom-bot") {
    const setup = proposeCustomBot(intent.request);
    const card = customBotCard(cardId("bot"), setup);
    reply(
      ctx,
      bot,
      "Here is the five-part setup for the new bot.",
      blocks({ kind: "custom-bot", payload: setup }, { kind: "option-card", payload: card }),
    );
  } else if (intent.kind === "handoff") {
    const targetTeam = intent.targetTeam;
    if (targetTeam === undefined || targetTeam === ctx.team) {
      const card = handoffTargetCard(cardId("handoff-target"), intent.request.slice(0, 4000));
      reply(
        ctx,
        bot,
        "Name the other team for this written handoff.",
        blocks({ kind: "option-card", payload: card }),
      );
    } else {
      const draft = {
        sourceTeam: ctx.team,
        targetTeam,
        summary: intent.request.slice(0, 4000),
        contract: "Written issue handoff. No shared chat.",
      };
      const card = handoffCard(cardId("handoff"), draft);
      reply(
        ctx,
        bot,
        "Cross-team work stays on a written issue.",
        blocks({ kind: "handoff", payload: draft }, { kind: "option-card", payload: card }),
      );
    }
  } else if (intent.kind === "feature") {
    const specification = specificationRequest(ctx, bot, intent.request);
    const selection = selectionText(ctx, bot, specification);
    const brief = currentBrief(ctx, specification, selection);
    const criteria = brief.criteria.length > 0 ? brief.criteria : acceptanceCriteria(specification);
    const target = planTargetFields(ctx, selection);
    const scoped = scopePlanCard(ctx, tailoredPlanCard(cardId("plan"), specification, criteria, modeled, brief, target), specification);
    const card = scoped.card;
    const fallback = "I drafted a short plan with acceptance criteria.";
    const answer = withScopeNotes(guardChatReply(renderModeledReply(modeled, fallback, true)), scoped.notes);
    reply(
      ctx,
      bot,
      answer,
      blocks(
        {
          kind: "plan",
          payload: {
            request: specification,
            humanGoal: brief.humanGoal,
            engineeringBrief: brief.briefText,
            files: brief.files,
            contracts: brief.contracts,
            criteria,
            ...target,
          },
        },
        { kind: "option-card", payload: card },
        spendBlock(ctx.store),
      ),
    );
  } else {
    const fallback = "Tell me the feature to build, a specialist bot to add, or a cross-team handoff to write.";
    const cardsShown = modeled?.options !== undefined && modeled.options.length > 0;
    const answer = guardChatReply(renderModeledReply(modeled, fallback, cardsShown));
    const visual: VisualBlock[] = [{ kind: "status", payload: { state: "ready" } }];
    if (modeled?.options !== undefined && modeled.options.length > 0) {
      visual.push({
        kind: "option-card",
        payload: {
          id: cardId("chat"),
          title: "Choose a next step",
          prompt: "Pick the recommended option, or another ranked choice.",
          mode: "single",
          skippable: true,
          openEnded: true,
          purpose: "generic",
          options: rankedOptions(rankPlanOptions(modeled.options, text)),
        },
      });
    }
    visual.push(spendBlock(ctx.store));
    reply(ctx, bot, answer, visual);
  }

  return { messages: ctx.store.listMessages(bot), snapshot: snapshot(ctx, bot) };
}

function findCard(store: TeamStore, bot: string, id: string): OptionCard | undefined {
  for (const message of store.listMessages(bot).slice().reverse()) {
    for (const block of message.blocks) {
      if (block.kind !== "option-card") continue;
      const parsed = optionCardSchema.safeParse(block.payload);
      if (parsed.success && parsed.data.id === id) return parsed.data;
    }
  }
  return undefined;
}

function deliveryAccepted(task: ReturnType<TeamStore["listTasks"]>[number] | undefined): boolean {
  if (task === undefined || task.status === "qa-failed") return false;
  if (typeof task.qaEvidence !== "string" || task.qaEvidence === "") return true;
  try {
    const checks = JSON.parse(task.qaEvidence) as { name?: unknown; ok?: unknown }[];
    if (!Array.isArray(checks)) return true;
    return !checks.some((item) => (item.name === "generate" || item.name === "generated-tests" || item.name === "path-ownership") && item.ok === false);
  } catch {
    return false;
  }
}

async function runDelivery(
  ctx: EngineContext,
  request: string,
  humanGoal = request,
  taskTitle = humanGoal,
  plan?: OptionCard,
): Promise<void> {
  const repos = persistedDeliveryRepos(ctx, plan, humanGoal);
  const root = planningRoot(ctx, repos);
  const before = root !== undefined && existsSync(root) ? checkoutFileSnapshot(root) : undefined;
  await deliverAndReport(ctx, request, humanGoal, taskTitle, plan);
  reportOutgoing(ctx);
  const latest = ctx.store.listTasks().slice().sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")))[0];
  if (deliveryAccepted(latest) && pendingIncomingRequests(memoryDataDir(ctx), ctx.team).length > 0) {
    const changed = root !== undefined && before !== undefined && existsSync(root) ? changedSinceSnapshot(root, before) : [];
    completeFulfilledRequests(memoryDataDir(ctx), ctx.team, changed, root);
  }
}

function storedTaskGoal(teamDir: string, task: { readonly id: string; readonly title: string }): string {
  const proof = readProofRecord(teamDir, task.id);
  const goal = proof?.acceptance?.userFacing[0]?.text;
  if (goal !== undefined && normalizeGoal(goal) === normalizeGoal(task.title)) return goal;
  return task.title;
}

async function deliverAndReport(
  ctx: EngineContext,
  request: string,
  humanGoal = request,
  taskTitle = humanGoal,
  plan?: OptionCard,
): Promise<void> {
  const earlierDir = dirname(ctx.store.file);
  for (const earlier of ctx.store.listTasks()) {
    const url = earlier.pullUrl ?? "";
    if (!/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(url)) continue;
    if (earlier.status === "closed" || earlier.status === "deployed") continue;
    if (normalizeGoal(storedTaskGoal(earlierDir, earlier)) !== normalizeGoal(humanGoal)) continue;
    if (readDeliveryGoals(earlierDir).some((item) => item.pullUrl === url)) continue;
    const state = legacyPullRequestState(url);
    if (state === "closed" || state === "merged") continue;
    recordOpenDelivery(earlierDir, humanGoal, url);
  }
  const earlierOverlap = overlappingDeliveryProblem(earlierDir, humanGoal);
  if (earlierOverlap !== undefined) {
    reply(ctx, "chief-of-staff", earlierOverlap, blocks({ kind: "status", payload: { state: "blocked" } }));
    return;
  }
  const taskId = `task-${randomUUID().slice(0, 8)}`;
  const repos = persistedDeliveryRepos(ctx, plan, humanGoal);
  const root = planningRoot(ctx, repos);
  ctx.store.upsertTask({ id: taskId, title: taskTitle.slice(0, 120), status: "building" });
  reply(
    ctx,
    "chief-of-staff",
    "Engineer is working against the configured target repository.",
    blocks({ kind: "progress", payload: { taskId, stage: "engineer", live: true } }),
  );

  const engineerProvider = ctx.engineerProvider ?? ctx.provider;
  const engineeringBrief =
    typeof plan?.context?.engineeringBrief === "string" && plan.context.engineeringBrief.trim() !== ""
      ? plan.context.engineeringBrief.trim()
      : "";
  const selectedPlan = request.trim();
  const approvedPlan =
    selectedPlan !== "" && engineeringBrief !== "" && selectedPlan !== engineeringBrief
      ? `${engineeringBrief}\nSelected plan option: ${selectedPlan}`.slice(0, 8000)
      : selectedPlan !== ""
        ? selectedPlan
        : engineeringBrief !== ""
          ? engineeringBrief
          : humanGoal;
  const requirements = featureRequirementTurns([
    ...ctx.store
      .listMessages("chief-of-staff")
      .filter((item) => item.role === "user")
      .map((item) => item.text),
    ...(selectedPlan !== "" && selectedPlan !== engineeringBrief ? [selectedPlan] : []),
  ]);
  const engineered = await runEngineer({
    team: ctx.team,
    title: approvedPlan,
    humanGoal,
    plan: approvedPlan,
    ...(requirements === "" ? {} : { requirements }),
    repos,
    teamDir: dirname(ctx.store.file),
    dataDir: memoryDataDir(ctx),
    ...(root === undefined ? {} : { targetRoot: root }),
    ...(engineerProvider === undefined ? {} : { provider: engineerProvider }),
    ...(plan?.context?.refactorOnly === true ? { refactorOnly: true } : {}),
    ...(ctx.dataDir === undefined ? {} : { dataDir: ctx.dataDir }),
    ...(ctx.configRoot === undefined ? {} : { configRoot: ctx.configRoot }),
  });
  ctx.store.upsertTask({
    id: taskId,
    title: taskTitle.slice(0, 120),
    status: "qa",
    issueUrl: engineered.issueUrl,
    pullUrl: engineered.pullUrl,
  });
  const unownedErrors = new Set<string>();
  for (const check of engineered.checks) {
    if (check.name !== "generate" || check.ok) continue;
    for (const line of check.detail.split("\n")) {
      const start = line.indexOf("Fix: ");
      if (start >= 0 && line.includes(UNOWNED_ROUTE_FAILURE)) unownedErrors.add(line.slice(start));
    }
  }
  for (const error of unownedErrors) {
    reply(ctx, "chief-of-staff", error, blocks({ kind: "status", payload: { state: "cross-team-request", taskId } }));
  }
  reply(
    ctx,
    "engineer",
    engineered.commit === ""
      ? `Engineer stopped on ${engineered.branch} without a recorded commit.`
      : `Recorded commit ${engineered.commit.slice(0, 12)} on ${engineered.branch}.`,
    blocks({
      kind: "status",
      payload: { state: "engineered", ...engineered },
    }),
  );

  const noChange =
    engineered.checks.some((check) => check.name === "product-change" && !check.ok) ||
    (engineered.commit === "" && engineered.checks.some((check) => check.detail.includes("the builder produced no change")));
  if (noChange) {
    ctx.store.upsertTask({
      id: taskId,
      title: taskTitle.slice(0, 120),
      status: "qa-failed",
      issueUrl: engineered.issueUrl,
      pullUrl: "",
      qaVerdict: "fail",
      qaEvidence: JSON.stringify(engineered.checks),
    });
    reply(
      ctx,
      "quality-assurance",
      "Independent checks failed: the builder produced no change.",
      blocks({ kind: "status", payload: { state: "no-change", taskId } }),
    );
    reply(
      ctx,
      "chief-of-staff",
      "The builder produced no change. No product code or test changes were delivered, only delivery metadata, so there is nothing to merge and deploy. Ask me to retry and the builder will continue the work.",
      blocks({ kind: "status", payload: { state: "no-change", taskId } }),
    );
    return;
  }
  const stub = engineered.mode === "local" || engineered.pullUrl.startsWith("local://");
  const qa = await runQualityAssurance({
    commit: engineered.commit,
    checks: engineered.checks,
    urls: ctx.qaUrls ?? [],
    mode: stub ? "local" : engineered.mode,
  });
  if (stub || qa.verdict === "stub") {
    ctx.store.upsertTask({
      id: taskId,
      title: taskTitle.slice(0, 120),
      status: "local-stub",
      issueUrl: engineered.issueUrl,
      pullUrl: engineered.pullUrl,
      qaVerdict: "stub",
      qaEvidence: JSON.stringify(qa.evidence),
    });
    reply(
      ctx,
      "quality-assurance",
      "Delivery ran in local stub mode. No real GitHub pull request or QA verification was recorded.",
      blocks({ kind: "qa-evidence", payload: { commit: engineered.commit, ...qa, verdict: "stub" } }),
    );
    reply(
      ctx,
      "chief-of-staff",
      "Delivery ran in local stub mode, so Quality Assurance is not marked passed and merge stays blocked.",
      blocks({ kind: "status", payload: { state: "local-stub", taskId } }),
    );
    return;
  }
  ctx.store.upsertTask({
    id: taskId,
    title: taskTitle.slice(0, 120),
    status: qa.verdict === "pass" ? "qa-passed" : "qa-failed",
    issueUrl: engineered.issueUrl,
    pullUrl: engineered.pullUrl,
    qaVerdict: qa.verdict,
    qaEvidence: JSON.stringify(qa.evidence),
  });
  reply(
    ctx,
    "quality-assurance",
    qa.verdict === "pass" ? "Independent checks passed." : "Independent checks failed.",
    blocks({ kind: "qa-evidence", payload: { commit: engineered.commit, ...qa } }),
  );

  if (qa.verdict !== "pass") {
    ctx.store.upsertTask({
      id: taskId,
      title: taskTitle.slice(0, 120),
      status: "qa-failed",
      issueUrl: engineered.issueUrl,
      pullUrl: engineered.pullUrl,
      qaVerdict: qa.verdict,
      qaEvidence: JSON.stringify(qa.evidence),
    });
    reply(
      ctx,
      "chief-of-staff",
      premiseFromChecks(engineered.checks) ?? "Quality Assurance did not pass, so merge and deploy stay blocked.",
      blocks({ kind: "status", payload: { state: "blocked", taskId } }),
    );
    return;
  }

  const graph = buildCustomerFlowGraph({
    team: ctx.team,
    targetRepos: ctx.targetRepos,
    title: humanGoal,
    ...(ctx.targetRoot === undefined ? {} : { targetRoot: ctx.targetRoot }),
  });
  const mermaid = customerFlowMermaid({ team: ctx.team, title: humanGoal, repos: ctx.targetRepos });
  const criteria = Array.isArray(plan?.context?.criteria)
    ? plan.context.criteria.filter((item): item is string => typeof item === "string" && item.trim() !== "")
    : [];
  const teamDir = dirname(ctx.store.file);
  const acceptance = acceptancePlanFromStoredPlan(plan?.context);
  const proof = await captureDeliveryProof({
    teamDir,
    commit: engineered.commit,
    criteria: acceptance.userFacing.map((item) => item.id),
    acceptance,
    repos: repos,
  });
  const browserExcluded = proof.manifest?.excluded ?? [];
  const reportedAcceptance = browserExcluded.length === 0 ? acceptance : {
    userFacing: acceptance.userFacing.filter((item) => !browserExcluded.some((entry) => entry.criterion === item.id)),
    excluded: [...acceptance.excluded, ...browserExcluded.map((item) => ({ text: item.criterion + ": " + item.text, reason: item.reason }))],
  };
  const requiredCriteria = proof.manifest === undefined
    ? acceptance.userFacing.map((item) => item.id)
    : [...proof.manifest.criteria, ...browserExcluded.map((item) => item.criterion)];
  writeProofRecord(teamDir, taskId, { commit: engineered.commit, criteria: requiredCriteria, acceptance: reportedAcceptance });
  recordLoopHealthProof(teamDir, proof.ok);
  const proofBlock: VisualBlock = {
    kind: "proof",
    payload: {
      commit: engineered.commit,
      ok: proof.ok,
      detail: proof.detail,
      criteria,
      shots: proof.manifest?.shots ?? [],
      recording: proof.manifest?.recording ?? "",
      ...(browserExcluded.length === 0 ? {} : { excluded: browserExcluded }),
    },
};
  if (!proof.ok) {
    ctx.store.upsertTask({
      id: taskId,
      title: taskTitle.slice(0, 120),
      status: "qa-failed",
      issueUrl: engineered.issueUrl,
      pullUrl: engineered.pullUrl,
      qaVerdict: "fail",
      qaEvidence: JSON.stringify(qa.evidence),
    });
    reply(
      ctx,
      "chief-of-staff",
      "Proof from the running app is missing for this commit, so merge and deploy stay blocked. " + proof.detail,
      blocks(proofBlock, { kind: "status", payload: { state: "blocked", taskId } }),
    );
    return;
  }
  const card = deployCard(cardId("deploy"), taskId);
  reply(
    ctx,
    "chief-of-staff",
    `Quality Assurance passed. Choose whether to merge and deploy.\n\n\`\`\`mermaid\n${mermaid}\n\`\`\``,
    blocks(
      { kind: "qa-evidence", payload: { commit: engineered.commit, ...qa } },
      proofBlock,
      { kind: "flow-preview", payload: graph },
      { kind: "option-card", payload: card },
    ),
  );
}

function premiseFromChecks(checks: readonly { readonly detail: string }[]): string | undefined {
  for (const check of checks) {
    const start = check.detail.indexOf("Stopped after two attempts");
    if (start < 0) continue;
    const rest = check.detail.slice(start);
    const end = rest.indexOf("\n");
    return end < 0 ? rest : rest.slice(0, end);
  }
  return undefined;
}

function mergeCheckouts(ctx: EngineContext, teamDir: string): { repo: string; dir: string }[] {
  const found: { repo: string; dir: string }[] = [];
  const configRoot = ctx.configRoot ?? ctx.targetRoot;
  for (const repo of ctx.targetRepos) {
    const delivered = checkoutPath(teamDir, repo);
    if (existsSync(delivered)) {
      found.push({ repo: repo.repo, dir: delivered });
      continue;
    }
    if (configRoot === undefined || configRoot === "") continue;
    const local = repo.path === undefined || repo.path === "" ? join(configRoot, "products", repo.name) : join(configRoot, repo.path);
    if (existsSync(local)) found.push({ repo: repo.repo, dir: local });
  }
  return found;
}

async function completeTask(ctx: EngineContext, taskId: string): Promise<void> {
  const task = ctx.store.listTasks().find((item) => item.id === taskId);
  if (task === undefined) throw new Error("Fix: the task is missing.");
  if (task.qaVerdict !== "pass") throw new Error("Fix: Quality Assurance has not passed this commit.");
  const proofTeamDir = dirname(ctx.store.file);
  const proofRecord = readProofRecord(proofTeamDir, taskId);
  const proofMissing = proofRecord === undefined
    ? ["Fix: no proof from the running app exists for this delivery."]
    : proofProblems({
        teamDir: proofTeamDir,
        commit: proofRecord.commit,
        criteria: proofRecord.criteria,
        checkouts: mergeCheckouts(ctx, proofTeamDir),
      });
  if (proofMissing.length > 0) {
    reply(
      ctx,
      "chief-of-staff",
      "Proof from the running app is missing for this commit, so merge and deploy stay blocked. " + proofMissing.join(" "),
      blocks({ kind: "status", payload: { state: "blocked", taskId } }),
    );
    return;
  }

  const live = ctx.targetRepos.find((repo) => repo.deployUrl !== undefined)?.deployUrl ?? `/${ctx.team}/`;
  const pullUrl = task.pullUrl ?? "";
  let mergeSha = "";
  if (process.env.TRIO_DELIVERY_MODE === "github") {
    const merged = await mergePullRequest({ pullUrl, title: task.title, teamDir: proofTeamDir });
    if (!merged.ok) {
      reply(
        ctx,
        "chief-of-staff",
        merged.error,
        blocks({ kind: "status", payload: { state: "blocked", taskId, error: merged.error } }),
      );
      return;
    }
    mergeSha = merged.sha;
  }
  markDeliveryMerged(proofTeamDir, pullUrl);
  if (process.env.TRIO_DELIVERY_MODE !== "github") recordLoopHealthOutcome(proofTeamDir, "merged");
  ctx.store.upsertTask({ ...task, status: "deployed" });
  withWorkspaceMemory(ctx, (memory) => {
    refreshRepoMemory(memory, {
      team: ctx.team,
      targetRepos: ctx.targetRepos,
      configuredRepos: configuredRepos(ctx),
      targetRoots: productRoots(ctx),
      ...(ctx.targetRoot === undefined ? {} : { targetRoot: ctx.targetRoot }),
    });
  });
  const graph = buildCustomerFlowGraph({
    team: ctx.team,
    targetRepos: ctx.targetRepos,
    title: task.title,
    ...(ctx.targetRoot === undefined ? {} : { targetRoot: ctx.targetRoot }),
  });
  const deployed = ctx.targetRepos.some((repo) => repo.deployUrl !== undefined);
  const confirmation = deployed
    ? mergeSha === ""
      ? "The change is live."
      : `The change is live. Merged ${pullUrl} at ${mergeSha.slice(0, 12)}.`
    : mergeSha === ""
      ? "Merged to main."
      : `Merged to main. Merged ${pullUrl} at ${mergeSha.slice(0, 12)}.`;
  reply(
    ctx,
    "chief-of-staff",
    confirmation,
    blocks({
      kind: "completion",
      payload: {
        liveUrl: live,
        pullUrl: task.pullUrl,
        issueUrl: task.issueUrl,
        qaVerdict: task.qaVerdict,
        qaEvidence: task.qaEvidence,
        graph: "flow",
        ...(mergeSha === "" ? {} : { mergeSha }),
      },
    }, { kind: "flow-preview", payload: graph }),
  );
}

export class SelectConflictError extends Error {
  readonly status = 409;
}

const activeTeamBuilds = new Set<string>();

export async function handleSelect(
  ctx: EngineContext,
  bot: string,
  input: { cardId: string; optionIds: readonly string[]; customText?: string; skip?: boolean },
): Promise<TurnResult> {
  assertBot(ctx, bot);
  const card = findCard(ctx.store, bot, input.cardId);
  if (card === undefined) throw new Error("Fix: that option card is not in this chat.");
  if (ctx.store.listApprovals().some((approval) => approval.cardId === card.id)) {
    throw new SelectConflictError("Fix: this option card was already approved.");
  }
  const requestedOptions = input.skip === true ? ["skip"] : [...input.optionIds];
  const requestedChoice = requestedOptions[0] ?? "";
  const startsBuild =
    input.skip !== true &&
    requestedChoice !== "skip" &&
    card.purpose === "plan" &&
    isPlanBuild(requestedChoice, planOption(card, requestedChoice));
  if (
    startsBuild &&
    (activeTeamBuilds.has(ctx.team) || ctx.store.listTasks().some((task) => task.status === "building"))
  ) {
    throw new SelectConflictError("Fix: this team already has an active build. Wait for it to finish before approving another plan.");
  }
  if (startsBuild) activeTeamBuilds.add(ctx.team);
  try {
    return await applySelect(ctx, bot, card, input);
  } finally {
    if (startsBuild) activeTeamBuilds.delete(ctx.team);
  }
}

async function applySelect(
  ctx: EngineContext,
  bot: string,
  card: OptionCard,
  input: { cardId: string; optionIds: readonly string[]; customText?: string; skip?: boolean },
): Promise<TurnResult> {
  const optionIds = input.skip === true ? ["skip"] : [...input.optionIds];
  if (optionIds.length === 0 && (input.customText === undefined || input.customText.trim() === "")) {
    throw new Error("Fix: pick an option, enter text, or skip.");
  }
  ctx.store.recordApproval({
    cardId: card.id,
    optionIds,
    actor: ctx.actor ?? "owner",
  });
  const optionLabels = optionIds.map((id) => {
    const options = [...card.options, ...(card.steps ?? []).flatMap((step) => step.options)];
    return options.find((option) => option.id === id)?.label ?? id;
  });
  ctx.store.appendMessage({
    bot,
    role: "user",
    text: input.skip === true ? "Skipped" : input.customText?.trim() || optionLabels.join(", "),
    blocks: [],
    selection: {
      cardId: card.id,
      optionIds,
      ...(input.customText === undefined ? {} : { customText: input.customText }),
    },
  });

  const chosen = optionIds[0] ?? "";
  const selected = planOption(card, chosen);
  if ((input.skip === true || chosen === "skip") && card.purpose === "charter") {
    deferCharterTurn(ctx, card);
  } else if (input.skip === true || chosen === "skip") {
    reply(ctx, bot, "Skipped. Nothing changed.", blocks({ kind: "status", payload: { state: "skipped" } }));
  } else if (card.purpose === "charter") {
    const slotKey = String(card.context?.slot ?? "");
    const slot = CHARTER_SLOTS.find((item) => item.nodeKey === slotKey);
    const pending = typeof card.context?.pendingRequest === "string" ? card.context.pendingRequest : undefined;
    const typed = input.customText?.trim() ?? "";
    if (chosen === "skip-slot" || slot === undefined) {
      deferCharterTurn(ctx, card);
    } else if (typed === "") {
      if (!askCharterQuestion(ctx, pending)) {
        reply(ctx, bot, "Charter placeholders can be filled later in chat.", blocks({ kind: "status", payload: { state: "charter-pending" } }));
      }
    } else {
      withWorkspaceMemory(ctx, (memory) => {
        writeCharterSlot(memory, { team: ctx.team, slot, content: typed, sourceRef: `chat:${ctx.team}` });
      });
      finishCharterTurn(ctx, pending);
    }
  } else if (card.purpose === "plan" && isPlanBuild(chosen, selected)) {
    const delivery = planDeliveryRequest(card, selected);
    await runDelivery(ctx, delivery.brief, delivery.humanGoal, delivery.taskTitle, delivery.card);
  } else if (card.purpose === "plan" && isPlanAdjust(chosen, selected)) {
    const request = typeof card.context?.request === "string" ? card.context.request : "Adjusted plan";
    const next = steppedCard(cardId("scope"), request);
    reply(ctx, bot, "Pick the scope choices, then continue.", blocks({ kind: "option-card", payload: next }));
  } else if (card.purpose === "scope") {
    const request = typeof card.context?.request === "string" ? card.context.request : "Adjusted plan";
    const custom = input.customText?.trim();
    const nextRequest = custom === undefined || custom === "" ? `${request} (${optionIds.join(", ")})` : custom;
    const selection = selectionText(ctx, bot, nextRequest);
    const brief = currentBrief(ctx, nextRequest, selection);
    const target = planTargetFields(ctx, selection);
    const next = planCard(cardId("plan"), nextRequest, brief.criteria, {
      engineeringBrief: brief.briefText,
      files: brief.files,
      contracts: brief.contracts,
      ...target,
    });
    reply(
      ctx,
      bot,
      "I drafted an adjusted plan.",
      blocks(
        {
          kind: "plan",
          payload: {
            request: nextRequest,
            humanGoal: brief.humanGoal,
            engineeringBrief: brief.briefText,
            files: brief.files,
            contracts: brief.contracts,
            criteria: brief.criteria,
            ...target,
          },
        },
        { kind: "option-card", payload: next },
      ),
    );
  } else if (card.purpose === "handoff" && card.context?.needsTarget === true) {
    const named = (input.customText ?? chosen).trim().toLowerCase();
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(named) || named === ctx.team) {
      throw new Error("Fix: name a different team id for the handoff.");
    }
    const draft = {
      sourceTeam: ctx.team,
      targetTeam: named,
      summary: String(card.context.summary ?? "Cross-team handoff"),
      contract: "Written issue handoff. No shared chat.",
    };
    const next = handoffCard(cardId("handoff"), draft);
    reply(ctx, bot, "Cross-team work stays on a written issue.", blocks({ kind: "handoff", payload: draft }, { kind: "option-card", payload: next }));
  } else if (card.purpose === "custom-bot" && chosen === "approve-bot") {
    const setup = customBotSchema.parse({
      id: slugBotId(String(card.context?.role ?? "specialist")),
      role: String(card.context?.role ?? "Specialist bot"),
      skills: String(card.context?.skills ?? "Specialist work"),
      tools: Array.isArray(card.context?.tools) ? card.context.tools : ["secret://github-token"],
      triggers: Array.isArray(card.context?.triggers) ? card.context.triggers : ["chat"],
      limits: String(card.context?.limits ?? "Needs a human yes for production changes."),
    });
    ctx.store.upsertBot(setup);
    ctx.store.remember(`Added custom bot ${setup.role}`, setup.id);
    rememberWorkspaceFact(ctx, `Added custom bot ${setup.role}`, `bot:${setup.id}`);
    reply(
      ctx,
      bot,
      `${setup.role} is now in this team's switcher.`,
      blocks({ kind: "custom-bot", payload: setup }, { kind: "status", payload: { state: "bot-added", id: setup.id } }),
    );
  } else if (card.purpose === "handoff" && chosen === "approve-handoff") {
    const sourceTeam = String(card.context?.sourceTeam ?? ctx.team);
    const targetTeam = String(card.context?.targetTeam ?? "orders");
    const summary = String(card.context?.summary ?? "Cross-team handoff");
    const contract = String(card.context?.contract ?? "Written issue");
    const created = await createHandoffIssue({
      sourceTeam,
      targetTeam,
      summary,
      contract,
      repos: ctx.targetRepos,
    });
    const record = ctx.store.recordHandoff({
      issueUrl: created.issueUrl,
      sourceTeam,
      targetTeam,
      status: "open",
      summary: `${summary} | ${contract}`,
    });
    currentGraph(ctx);
    reply(
      ctx,
      bot,
      "Wrote the cross-team handoff issue.",
      blocks({ kind: "handoff", payload: record }, { kind: "flow-preview", payload: currentGraph(ctx) }),
    );
  } else if (card.purpose === "deploy" && chosen === "merge-deploy") {
    const taskId = String(card.context?.taskId ?? "");
    await completeTask(ctx, taskId);
  } else if (card.purpose === "generic" && !isPlanHold(chosen, selected)) {
    const request = proposalPlanRequest(ctx, card, selected);
    const selection = selectionText(ctx, bot, request);
    const brief = currentBrief(ctx, request, selection);
    const scoped = scopePlanCard(ctx, tailoredPlanCard(cardId("plan"), request, brief.criteria, undefined, brief, planTargetFields(ctx, selection)), request);
    const next = scoped.card;
    replyPlan(ctx, request, brief, next, withScopeNotes("I drafted a short plan with acceptance criteria.", scoped.notes));
  } else {
    reply(
      ctx,
      bot,
      input.customText?.trim() || `Recorded ${chosen}.`,
      blocks({ kind: "status", payload: { state: "noted", optionIds } }),
    );
  }

  return { messages: ctx.store.listMessages(bot), snapshot: snapshot(ctx, bot) };
}

export function saveGraphUi(
  ctx: EngineContext,
  state: { collapsed?: readonly string[]; hiddenConnections?: readonly string[] },
): WorkspaceSnapshot {
  const current = ctx.store.loadGraphState();
  ctx.store.saveGraphState({
    collapsed: state.collapsed ?? current?.collapsed ?? [],
    hiddenConnections: state.hiddenConnections ?? current?.hiddenConnections ?? [],
    graph: current?.graph ?? currentGraph(ctx),
  });
  return snapshot(ctx);
}

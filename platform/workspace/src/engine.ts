import { randomUUID } from "node:crypto";
import { dirname } from "node:path";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import type { TeamStore, VisualBlock } from "../../team-store/src/index.ts";
import { DEFAULT_BOTS, knownBotIds, slugBotId } from "./bots.ts";
import { customBotCard, deployCard, handoffCard, handoffTargetCard, planCard, steppedCard } from "./cards.ts";
import { extractJsonObject } from "./generate.ts";
import { createHandoffIssue, runEngineer, runQualityAssurance } from "./delivery.ts";
import { buildFlowGraph } from "./graph.ts";
import { acceptanceCriteria, classifyIntent, proposeCustomBot } from "./intent.ts";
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
  readonly actor?: string;
  readonly onProgress?: () => void;
};

export type TurnResult = {
  readonly messages: ReturnType<TeamStore["listMessages"]>;
  readonly snapshot: WorkspaceSnapshot;
};

export type WorkspaceSnapshot = {
  readonly team: string;
  readonly bots: ReturnType<TeamStore["listBots"]>;
  readonly defaultBots: typeof DEFAULT_BOTS;
  readonly messages: ReturnType<TeamStore["listMessages"]>;
  readonly tasks: ReturnType<TeamStore["listTasks"]>;
  readonly memory: ReturnType<TeamStore["listMemory"]>;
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

export function ensureDefaultBots(store: TeamStore): void {
  const existing = new Set(store.listBots().map((bot) => bot.id));
  for (const bot of DEFAULT_BOTS) {
    if (!existing.has(bot.id)) store.upsertBot(bot);
  }
}

export function currentGraph(ctx: EngineContext, changedPaths: readonly string[] = []): FlowGraph {
  const saved = ctx.store.loadGraphState();
  const graph = buildFlowGraph({
    team: ctx.team,
    targetRepos: ctx.targetRepos,
    handoffs: ctx.store.listHandoffs(),
    changedPaths,
    ...(ctx.targetRoot === undefined ? {} : { targetRoot: ctx.targetRoot }),
  });
  ctx.store.saveGraphState({
    collapsed: saved?.collapsed ?? [],
    hiddenConnections: saved?.hiddenConnections ?? [],
    graph,
  });
  return graph;
}

export function snapshot(ctx: EngineContext, bot?: string): WorkspaceSnapshot {
  ensureDefaultBots(ctx.store);
  const usage = ctx.store.listUsage();
  const saved = ctx.store.loadGraphState();
  return {
    team: ctx.team,
    bots: ctx.store.listBots(),
    defaultBots: DEFAULT_BOTS,
    messages: ctx.store.listMessages(bot),
    tasks: ctx.store.listTasks(),
    memory: ctx.store.listMemory(),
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
  ensureDefaultBots(ctx.store);
  if (!knownBotIds(ctx.store.listBots()).includes(bot) && !DEFAULT_BOTS.some((item) => item.id === bot)) {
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

export const CHAT_MAX_TOKENS = 4096;

function chatPrompt(ctx: EngineContext, bot: string, text: string): string {
  const repos = ctx.targetRepos.map((repo) => `${repo.name}=${repo.repo}@${repo.defaultBranch}`).join(", ");
  const chief = bot === "chief-of-staff";
  return [
    `You are the ${bot} bot for the ${ctx.team} team.`,
    `Configured teams: ${(configuredTeams(ctx).join(", ") || ctx.team)}`,
    `Target repositories: ${repos || "none"}`,
    chief
      ? "Return only JSON with keys reply, diagram, and options. options items use id, label, and detail."
      : "Reply in plain English. When a decision is useful, include ranked options with the recommended choice at rank 1.",
    chief
      ? "reply is 2-3 concise sentences. diagram is a compact 4-8 node Mermaid flowchart starting with Customer. Each option detail is 1-2 short plain-English sentences under 180 characters."
      : "If a diagram helps, include a mermaid flowchart.",
    chief ? "Keep the JSON compact so the full object completes well inside the output token budget." : "Prefer JSON with keys reply, diagram, and options. options items use id, label, and detail.",
    "Conversation:",
    historyText(ctx, bot),
    `User: ${text}`,
  ].join("\n");
}

export type ModelChat = {
  readonly reply: string;
  readonly diagram?: string;
  readonly options?: readonly { id: string; label: string; detail?: string }[];
};

function optionFromUnknown(item: unknown): { id: string; label: string; detail?: string } | undefined {
  if (typeof item !== "object" || item === null) return undefined;
  const option = item as { id?: unknown; label?: unknown; detail?: unknown };
  if (typeof option.id !== "string" || typeof option.label !== "string") return undefined;
  return {
    id: option.id,
    label: option.label,
    ...(typeof option.detail === "string" ? { detail: option.detail } : {}),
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

function extractCompleteOptions(raw: string): { id: string; label: string; detail?: string }[] {
  const marker = /"options"\s*:\s*\[/.exec(raw);
  if (marker === null) return [];
  const options: { id: string; label: string; detail?: string }[] = [];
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

function withDiagram(replyText: string, diagram: string | undefined): string {
  if (diagram === undefined) return replyText;
  const body = stripMermaidFences(diagram);
  if (body === "") return replyText;
  const fenced = `\`\`\`mermaid\n${body}\n\`\`\``;
  if (replyText.includes(fenced)) return replyText;
  return `${replyText}\n\n${fenced}`;
}

function withRankedOptions(
  replyText: string,
  options: readonly { id: string; label: string; detail?: string }[] | undefined,
): string {
  if (options === undefined || options.length === 0) return replyText;
  if (options.every((option) => replyText.includes(option.label))) return replyText;
  const lines = options.map((option, index) => {
    const detail = option.detail === undefined || option.detail.trim() === "" ? "" : `: ${option.detail.trim()}`;
    return `${index + 1}. ${option.label}${detail}`;
  });
  return `${replyText}\n\nRanked plans:\n${lines.join("\n")}`;
}

function renderModeledReply(modeled: ModelChat | undefined, fallback: string): string {
  if (modeled === undefined || modeled.reply === "") return fallback;
  return withRankedOptions(withDiagram(modeled.reply, modeled.diagram), modeled.options);
}

function rankedOptions(
  items: readonly { id: string; label: string; detail?: string }[],
): OptionCard["options"] {
  return items.map((item, index) => ({
    id: item.id,
    label: item.label,
    rank: index + 1,
    recommended: index === 0,
    ...(item.detail === undefined ? {} : { detail: item.detail }),
  }));
}

function tailoredPlanCard(cardId: string, request: string, criteria: readonly string[], chat: ModelChat | undefined): OptionCard {
  const base = planCard(cardId, request, criteria);
  if (chat?.options === undefined) return base;
  const ids = chat.options.map((option) => option.id);
  if (ids[0] !== "approve-build" || !ids.includes("adjust-scope") || !ids.includes("hold")) return base;
  return { ...base, options: rankedOptions(chat.options) };
}

export async function handleChat(ctx: EngineContext, bot: string, message: string): Promise<TurnResult> {
  assertBot(ctx, bot);
  const text = message.trim();
  if (text === "") throw new Error("Fix: the message is empty.");
  ctx.store.appendMessage({ bot, role: "user", text, blocks: [] });
  ctx.store.recordUsage(bot, 1);

  const modeled =
    ctx.provider === undefined
      ? undefined
      : parseModelChat(await completeOrFallback(ctx.provider, chatPrompt(ctx, bot, text), "", CHAT_MAX_TOKENS));

  if (bot !== "chief-of-staff") {
    const fallback = `${bot} recorded the request and will report through this team's chat.`;
    const answer = renderModeledReply(modeled, fallback);
    reply(ctx, bot, answer, blocks({ kind: "status", payload: { state: "noted", bot } }, spendBlock(ctx.store)));
    return { messages: ctx.store.listMessages(bot), snapshot: snapshot(ctx, bot) };
  }

  const intent = classifyIntent(text, configuredTeams(ctx));
  if (intent.kind === "remember") {
    ctx.store.remember(intent.text, "chief-of-staff");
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
    const criteria = acceptanceCriteria(intent.request);
    const card = tailoredPlanCard(cardId("plan"), intent.request, criteria, modeled);
    const fallback = "I drafted a short plan with acceptance criteria.";
    const answer = renderModeledReply(modeled, fallback);
    reply(
      ctx,
      bot,
      answer,
      blocks(
        { kind: "plan", payload: { request: intent.request, criteria } },
        { kind: "option-card", payload: card },
        spendBlock(ctx.store),
      ),
    );
  } else {
    const fallback = "Tell me the feature to build, a specialist bot to add, or a cross-team handoff to write.";
    const answer = renderModeledReply(modeled, fallback);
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
          options: rankedOptions(modeled.options),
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

async function runDelivery(ctx: EngineContext, request: string): Promise<void> {
  const taskId = `task-${randomUUID().slice(0, 8)}`;
  ctx.store.upsertTask({ id: taskId, title: request.slice(0, 120), status: "building" });
  reply(
    ctx,
    "chief-of-staff",
    "Engineer is working against the configured target repository.",
    blocks({ kind: "progress", payload: { taskId, stage: "engineer", live: true } }),
  );

  const engineered = await runEngineer({
    team: ctx.team,
    title: request,
    repos: ctx.targetRepos,
    teamDir: dirname(ctx.store.file),
    ...(ctx.targetRoot === undefined ? {} : { targetRoot: ctx.targetRoot }),
    ...(ctx.provider === undefined ? {} : { provider: ctx.provider }),
  });
  ctx.store.upsertTask({
    id: taskId,
    title: request.slice(0, 120),
    status: "qa",
    issueUrl: engineered.issueUrl,
    pullUrl: engineered.pullUrl,
  });
  reply(
    ctx,
    "engineer",
    `Recorded commit ${engineered.commit.slice(0, 12)} on ${engineered.branch}.`,
    blocks({
      kind: "status",
      payload: { state: "engineered", ...engineered },
    }),
  );

  const qa = await runQualityAssurance({
    commit: engineered.commit,
    checks: engineered.checks,
    urls: ctx.qaUrls ?? [],
  });
  ctx.store.upsertTask({
    id: taskId,
    title: request.slice(0, 120),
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
      title: request.slice(0, 120),
      status: "qa-failed",
      issueUrl: engineered.issueUrl,
      pullUrl: engineered.pullUrl,
      qaVerdict: qa.verdict,
      qaEvidence: JSON.stringify(qa.evidence),
    });
    reply(
      ctx,
      "chief-of-staff",
      "Quality Assurance did not pass, so merge and deploy stay blocked.",
      blocks({ kind: "status", payload: { state: "blocked", taskId } }),
    );
    return;
  }

  const graph = currentGraph(ctx, ["web", "api"]);
  const card = deployCard(cardId("deploy"), taskId);
  reply(
    ctx,
    "chief-of-staff",
    "Quality Assurance passed. Choose whether to merge and deploy.",
    blocks(
      { kind: "qa-evidence", payload: { commit: engineered.commit, ...qa } },
      { kind: "flow-preview", payload: graph },
      { kind: "option-card", payload: card },
    ),
  );
}

function completeTask(ctx: EngineContext, taskId: string): void {
  const task = ctx.store.listTasks().find((item) => item.id === taskId);
  if (task === undefined) throw new Error("Fix: the task is missing.");
  if (task.qaVerdict !== "pass") throw new Error("Fix: Quality Assurance has not passed this commit.");
  const live = ctx.targetRepos.find((repo) => repo.deployUrl !== undefined)?.deployUrl ?? `/${ctx.team}/`;
  ctx.store.upsertTask({ ...task, status: "deployed" });
  const graph = currentGraph(ctx, ["web", "api"]);
  reply(
    ctx,
    "chief-of-staff",
    "The change is live.",
    blocks({
      kind: "completion",
      payload: {
        liveUrl: live,
        pullUrl: task.pullUrl,
        issueUrl: task.issueUrl,
        qaVerdict: task.qaVerdict,
        qaEvidence: task.qaEvidence,
        graph: "flow",
      },
    }, { kind: "flow-preview", payload: graph }),
  );
}

export async function handleSelect(
  ctx: EngineContext,
  bot: string,
  input: { cardId: string; optionIds: readonly string[]; customText?: string; skip?: boolean },
): Promise<TurnResult> {
  assertBot(ctx, bot);
  const card = findCard(ctx.store, bot, input.cardId);
  if (card === undefined) throw new Error("Fix: that option card is not in this chat.");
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
  if (input.skip === true || chosen === "skip") {
    reply(ctx, bot, "Skipped. Nothing changed.", blocks({ kind: "status", payload: { state: "skipped" } }));
  } else if (card.purpose === "plan" && chosen === "approve-build") {
    const request = typeof card.context?.request === "string" ? card.context.request : "Approved plan";
    await runDelivery(ctx, request);
  } else if (card.purpose === "plan" && chosen === "adjust-scope") {
    const request = typeof card.context?.request === "string" ? card.context.request : "Adjusted plan";
    const next = steppedCard(cardId("scope"), request);
    reply(ctx, bot, "Pick the scope choices, then continue.", blocks({ kind: "option-card", payload: next }));
  } else if (card.purpose === "scope") {
    const request = typeof card.context?.request === "string" ? card.context.request : "Adjusted plan";
    const custom = input.customText?.trim();
    const nextRequest = custom === undefined || custom === "" ? `${request} (${optionIds.join(", ")})` : custom;
    const criteria = acceptanceCriteria(nextRequest);
    const next = planCard(cardId("plan"), nextRequest, criteria);
    reply(
      ctx,
      bot,
      "I drafted an adjusted plan.",
      blocks({ kind: "plan", payload: { request: nextRequest, criteria } }, { kind: "option-card", payload: next }),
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
    completeTask(ctx, taskId);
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

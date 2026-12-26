import { dirname } from "node:path";

import { z } from "zod";

import { openTeamStore } from "../../team-store/src/index.ts";
import { loadConfiguredTeams, loadTargetRepos, resolveDataDir, resolveTargetRoot } from "./config.ts";
import { handleChat, handleSelect, snapshot, type EngineContext } from "./engine.ts";
import { loadProductWorkspace, roleModel } from "./product-config.ts";
import { createWorkspaceProvider } from "./provider.ts";
import { BOT_ID, TEAM_NAME, chatRequestSchema, selectRequestSchema } from "./schema.ts";

export const workspaceToolTeamSchema = z
  .object({
    team: z.string().regex(TEAM_NAME),
    root: z.string().min(1),
    dataDir: z.string().min(1).optional(),
  })
  .strict();

export const workspaceChatToolSchema = workspaceToolTeamSchema
  .extend({
    bot: z.string().regex(BOT_ID).default("chief-of-staff"),
    message: z.string().trim().min(1).max(4000),
  })
  .strict();

export const workspaceSelectToolSchema = workspaceToolTeamSchema
  .extend({
    bot: z.string().regex(BOT_ID).default("chief-of-staff"),
    cardId: selectRequestSchema.shape.cardId,
    optionIds: selectRequestSchema.shape.optionIds,
    customText: z.string().max(2000).optional(),
    skip: z.boolean().optional(),
  })
  .strict();

export const workspaceSnapshotToolSchema = workspaceToolTeamSchema
  .extend({
    bot: z.string().regex(BOT_ID).optional(),
  })
  .strict();

function contextFor(input: z.infer<typeof workspaceToolTeamSchema>): EngineContext {
  const repos = loadTargetRepos(input.root, input.team);
  const store = openTeamStore({ team: input.team, dataDir: resolveDataDir(input.dataDir, input.root) });
  const targetRoot = resolveTargetRoot(input.team, repos, input.root, dirname(store.file));
  const workspace = loadProductWorkspace(input.root);
  const chatModel = roleModel(workspace, "chat") ?? roleModel(workspace, "chief_of_staff");
  const engineerModel = roleModel(workspace, "engineer");
  const provider = chatModel === undefined ? createWorkspaceProvider() : createWorkspaceProvider(chatModel);
  const engineerProvider = engineerModel === undefined ? provider : createWorkspaceProvider(engineerModel);
  return {
    team: input.team,
    store,
    targetRepos: repos,
    teams: loadConfiguredTeams(input.root),
    configRoot: input.root,
    dataDir: resolveDataDir(input.dataDir, input.root),
    ...(targetRoot === undefined ? {} : { targetRoot }),
    ...(provider === undefined ? {} : { provider }),
    ...(engineerProvider === undefined ? {} : { engineerProvider }),
    actor: input.team,
  };
}

export async function workspaceChatTool(raw: unknown) {
  const input = workspaceChatToolSchema.parse(raw);
  const parsed = chatRequestSchema.parse({ bot: input.bot, message: input.message });
  const ctx = contextFor(input);
  try {
    return (await handleChat(ctx, parsed.bot, parsed.message)).snapshot;
  } finally {
    ctx.store.close();
  }
}

export async function workspaceSelectTool(raw: unknown) {
  const input = workspaceSelectToolSchema.parse(raw);
  const ctx = contextFor(input);
  try {
    return (
      await handleSelect(ctx, input.bot, {
        cardId: input.cardId,
        optionIds: input.optionIds,
        ...(input.customText === undefined ? {} : { customText: input.customText }),
        ...(input.skip === undefined ? {} : { skip: input.skip }),
      })
    ).snapshot;
  } finally {
    ctx.store.close();
  }
}

export function workspaceSnapshotTool(raw: unknown) {
  const input = workspaceSnapshotToolSchema.parse(raw);
  const ctx = contextFor(input);
  try {
    return snapshot(ctx, input.bot);
  } finally {
    ctx.store.close();
  }
}

export const WORKSPACE_TOOLS = [
  {
    name: "workspace_chat",
    description: "Send a plain-language message to one team's isolated bot chat.",
    schema: workspaceChatToolSchema,
  },
  {
    name: "workspace_select",
    description: "Record a ranked option-card tap and resume that team's workflow.",
    schema: workspaceSelectToolSchema,
  },
  {
    name: "workspace_snapshot",
    description: "Read one team's chat, memory, tasks, bots, and customer-first graph.",
    schema: workspaceSnapshotToolSchema,
  },
] as const;

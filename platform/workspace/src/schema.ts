import { z } from "zod";

export const TEAM_NAME = /^[a-z][a-z0-9-]{0,31}$/;
export const BOT_ID = /^[a-z][a-z0-9-]{0,63}$/;
export const CARD_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export const productRoleSchema = z.enum(["frontend", "backend", "fullstack"]);
export const productStackSchema = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);

export const targetRepoSchema = z
  .object({
    name: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
    repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
    defaultBranch: z.string().regex(/^[A-Za-z0-9._/-]{1,128}$/),
    deployUrl: z.string().regex(/^https:\/\/\S+$/).optional(),
    role: productRoleSchema.optional(),
    stack: productStackSchema.optional(),
    path: z.string().regex(/^[A-Za-z0-9._/-]{1,128}$/).optional(),
    ownedPaths: z.array(z.string().min(1)).optional(),
    sharedPaths: z
      .array(
        z
          .object({
            path: z.string().min(1),
            owner: z.string().regex(TEAM_NAME),
          })
          .strict(),
      )
      .optional(),
    contexts: z.array(z.string().min(1)).optional(),
  })
  .strict();

export const optionSchema = z
  .object({
    id: z.string().regex(CARD_ID),
    label: z.string().min(1).max(200),
    detail: z.string().max(400).optional(),
    paths: z.array(z.string().min(1)).optional(),
    rank: z.number().int().positive(),
    recommended: z.boolean(),
  })
  .strict();

export const optionCardSchema = z
  .object({
    id: z.string().regex(CARD_ID),
    title: z.string().min(1).max(200),
    prompt: z.string().min(1).max(800),
    mode: z.enum(["single", "multi", "stepped"]),
    skippable: z.boolean(),
    openEnded: z.boolean(),
    options: z.array(optionSchema).min(1).max(12),
    steps: z
      .array(
        z
          .object({
            id: z.string().regex(CARD_ID),
            prompt: z.string().min(1).max(400),
            options: z.array(optionSchema).min(1).max(12),
          })
          .strict(),
      )
      .optional(),
    purpose: z.enum(["plan", "custom-bot", "handoff", "deploy", "scope", "generic", "charter"]),
    context: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const visualBlockSchema = z
  .object({
    kind: z.enum([
      "status",
      "plan",
      "qa-evidence",
      "proof",
      "spend",
      "flow-preview",
      "option-card",
      "completion",
      "handoff",
      "custom-bot",
      "progress",
    ]),
    payload: z.unknown(),
  })
  .strict();

export const memoryNodeTypeSchema = z.enum([
  "ProductCharter",
  "DomainRule",
  "GlossaryTerm",
  "Repository",
  "ServiceContract",
  "ApiContract",
  "Decision",
  "Squad",
]);

export const memoryWriteSchema = z
  .object({
    id: z.string().regex(CARD_ID).optional(),
    nodeKey: z.string().regex(/^[a-z][a-z0-9:._/-]{0,127}$/).optional(),
    type: memoryNodeTypeSchema.optional(),
    title: z.string().trim().min(1).max(200).optional(),
    content: z.string().trim().min(1).max(4000),
    sourceRef: z.string().trim().min(1).max(400).optional(),
    supersedesId: z.string().regex(CARD_ID).optional(),
  })
  .strict();

export const memoryArchiveSchema = z
  .object({
    id: z.string().regex(CARD_ID),
  })
  .strict();

export const memoryPurgeSchema = z
  .object({
    ids: z.array(z.string().regex(CARD_ID)).max(200).optional(),
    olderThan: z.string().min(1).max(40).optional(),
  })
  .strict();

export const collectionArchiveSchema = z
  .object({
    ids: z.array(z.string().regex(CARD_ID)).min(1).max(200),
  })
  .strict();

export const collectionPurgeSchema = z
  .object({
    ids: z.array(z.string().regex(CARD_ID)).min(1).max(200),
    confirmCount: z.number().int().nonnegative(),
  })
  .strict();

export const chatRequestSchema = z
  .object({
    bot: z.string().regex(BOT_ID).default("chief-of-staff"),
    message: z.string().trim().min(1).max(4000),
  })
  .strict();

export const selectRequestSchema = z
  .object({
    bot: z.string().regex(BOT_ID).default("chief-of-staff"),
    cardId: z.string().regex(CARD_ID),
    optionIds: z.array(z.string().regex(CARD_ID)).max(12),
    customText: z.string().max(2000).optional(),
    skip: z.boolean().optional(),
  })
  .strict();

export const customBotSchema = z
  .object({
    id: z.string().regex(BOT_ID),
    role: z.string().min(1).max(200),
    skills: z.string().min(1).max(800),
    tools: z.array(z.string().regex(/^(secret:\/\/|env:)[A-Za-z0-9_./:-]+$|^[a-z][a-z0-9-]{0,63}$/)).max(16),
    triggers: z.array(z.string().min(1).max(120)).max(16),
    limits: z.string().min(1).max(400),
  })
  .strict();

export const handoffDraftSchema = z
  .object({
    sourceTeam: z.string().regex(TEAM_NAME),
    targetTeam: z.string().regex(TEAM_NAME),
    summary: z.string().min(1).max(4000),
    contract: z.string().min(1).max(800),
  })
  .strict();

export const graphNodeSchema = z
  .object({
    id: z.string().min(1).max(128),
    type: z.enum(["customer", "group", "application", "service", "agent", "store", "handoff"]),
    title: z.string().min(1).max(120),
    path: z.string().max(240),
    owner: z.string().max(64),
    attributes: z.array(z.object({ label: z.string(), value: z.string() }).strict()).max(12),
    changed: z.boolean(),
    column: z.number().int().nonnegative(),
  })
  .strict();

export const graphEdgeSchema = z
  .object({
    id: z.string().min(1).max(128),
    from: z.string().min(1).max(128),
    to: z.string().min(1).max(128),
    label: z.string().min(1).max(80),
  })
  .strict();

export const flowGraphSchema = z
  .object({
    root: z.literal("customer"),
    nodes: z.array(graphNodeSchema).min(1),
    edges: z.array(graphEdgeSchema),
  })
  .strict();

export type TargetRepo = z.infer<typeof targetRepoSchema>;
export type OptionCard = z.infer<typeof optionCardSchema>;
export type VisualBlock = z.infer<typeof visualBlockSchema>;
export type ChatRequest = z.infer<typeof chatRequestSchema>;
export type SelectRequest = z.infer<typeof selectRequestSchema>;
export type CustomBotSetup = z.infer<typeof customBotSchema>;
export type HandoffDraft = z.infer<typeof handoffDraftSchema>;
export type FlowGraph = z.infer<typeof flowGraphSchema>;
export type MemoryWrite = z.infer<typeof memoryWriteSchema>;
export type MemoryArchive = z.infer<typeof memoryArchiveSchema>;
export type MemoryPurge = z.infer<typeof memoryPurgeSchema>;
export type GraphNode = z.infer<typeof graphNodeSchema>;
export type GraphEdge = z.infer<typeof graphEdgeSchema>;

export function parseOrThrow<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`Fix: ${label} failed schema checks.`);
  }
  return parsed.data;
}

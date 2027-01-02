import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { openWorkspaceMemory, type MemoryNode, type MemoryNodeType, type WorkspaceMemory } from "../../team-store/src/workspace-memory.ts";
import type { OptionCard } from "./schema.ts";
import type { RepoIndex } from "./repo-index.ts";

export const CHARTER_PLACEHOLDER = "unset";
export const CHARTER_DEFERRED = "deferred";
export const CHARTER_QA_DEFERRED_KEY = "charter:qa-deferred";
export const CHARTER_SNAPSHOT = ".trio/charter.json";

export type CharterSlot = {
  readonly nodeKey: string;
  readonly type: MemoryNodeType;
  readonly title: string;
  readonly question: string;
};

export const CHARTER_SLOTS: readonly CharterSlot[] = [
  { nodeKey: "charter:product-name", type: "ProductCharter", title: "Product name", question: "What is the product name?" },
  { nodeKey: "charter:mission", type: "ProductCharter", title: "Mission", question: "What is the product mission?" },
  { nodeKey: "charter:target-audience", type: "ProductCharter", title: "Target audience", question: "Who is the target audience?" },
  { nodeKey: "glossary:core", type: "GlossaryTerm", title: "Domain glossary", question: "What core domain words should every team use?" },
  { nodeKey: "charter:brand-tokens", type: "ProductCharter", title: "Brand cues", question: "What design or brand cues should the product follow?" },
  { nodeKey: "charter:architecture", type: "ProductCharter", title: "Repository roles", question: "What roles do the repositories and packages play?" },
  { nodeKey: "rule:team-boundaries", type: "DomainRule", title: "Team boundaries", question: "How should teams split ownership?" },
];

function ranked(items: readonly { id: string; label: string; detail?: string }[]): OptionCard["options"] {
  return items.map((item, index) => ({
    id: item.id,
    label: item.label,
    rank: index + 1,
    recommended: index === 0,
    ...(item.detail === undefined ? {} : { detail: item.detail }),
  }));
}

export function normalizeProductName(content: string): string {
  let value = content.trim();
  let previous = "";
  while (value !== previous) {
    previous = value;
    value = value
      .replace(/^[\s"'`\u201c\u201d\u2018\u2019]+/, "")
      .replace(/[\s"'`\u201c\u201d\u2018\u2019]+$/, "")
      .replace(/[.!?,;:]+$/, "")
      .trim();
  }
  return value === "" ? content.trim() : value;
}

function normalizedSlotContent(nodeKey: string, title: string, content: string): string {
  if (nodeKey !== "charter:product-name" && title !== "Product name") return content;
  return normalizeProductName(content);
}

export function isPlaceholderContent(content: string): boolean {
  const value = content.trim().toLowerCase();
  return (
    value === "" ||
    value === CHARTER_PLACEHOLDER ||
    value === CHARTER_DEFERRED ||
    value === "placeholder" ||
    value === "todo" ||
    value === "tbd" ||
    value === "unconfigured"
  );
}

export function isDeferredContent(content: string): boolean {
  return content.trim().toLowerCase() === CHARTER_DEFERRED;
}

function activeByKey(memory: WorkspaceMemory, nodeKey: string): MemoryNode | undefined {
  return memory.listNodes({ status: "active", query: nodeKey, pageSize: 20 }).items.find((node) => node.nodeKey === nodeKey);
}

export function ensureCharterPlaceholders(memory: WorkspaceMemory, team: string): void {
  for (const slot of CHARTER_SLOTS) {
    if (activeByKey(memory, slot.nodeKey) !== undefined) continue;
    memory.writeFact({
      nodeKey: slot.nodeKey,
      type: slot.type,
      title: slot.title,
      content: CHARTER_PLACEHOLDER,
      team,
      sourceRef: "charter:placeholder",
    });
  }
}

export function seedCharterPlaceholders(dataDir: string, team: string): void {
  const memory = openWorkspaceMemory({ dataDir });
  try {
    const missing = CHARTER_SLOTS.every((slot) => activeByKey(memory, slot.nodeKey) === undefined);
    if (missing) ensureCharterPlaceholders(memory, team);
  } finally {
    memory.close();
  }
}

export function unresolvedCharterSlots(memory: WorkspaceMemory): CharterSlot[] {
  return CHARTER_SLOTS.filter((slot) => {
    const node = activeByKey(memory, slot.nodeKey);
    return node === undefined || isPlaceholderContent(node.content);
  });
}

export function pendingCharterSlots(memory: WorkspaceMemory): CharterSlot[] {
  return CHARTER_SLOTS.filter((slot) => {
    const node = activeByKey(memory, slot.nodeKey);
    if (node === undefined) return false;
    return isPlaceholderContent(node.content) && !isDeferredContent(node.content);
  });
}

export function charterQaDeferred(memory: WorkspaceMemory): boolean {
  const node = activeByKey(memory, CHARTER_QA_DEFERRED_KEY);
  return node !== undefined && isDeferredContent(node.content);
}

export function charterQaActive(memory: WorkspaceMemory): boolean {
  if (charterQaDeferred(memory)) return false;
  return pendingCharterSlots(memory).length > 0;
}

export function deferCharterSlot(memory: WorkspaceMemory, team: string, slot: CharterSlot): void {
  writeCharterSlot(memory, { team, slot, content: CHARTER_DEFERRED, sourceRef: `chat:${team}` });
  memory.writeFact({
    nodeKey: CHARTER_QA_DEFERRED_KEY,
    type: "ProductCharter",
    title: "Charter Q&A",
    content: CHARTER_DEFERRED,
    team,
    sourceRef: `chat:${team}`,
  });
}

export function writeCharterSlot(
  memory: WorkspaceMemory,
  input: { readonly team: string; readonly slot: CharterSlot; readonly content: string; readonly sourceRef: string },
): MemoryNode {
  const content = normalizedSlotContent(input.slot.nodeKey, input.slot.title, input.content.trim());
  const result = memory.writeFact({
    nodeKey: input.slot.nodeKey,
    type: input.slot.type,
    title: input.slot.title,
    content,
    team: input.team,
    sourceRef: input.sourceRef,
  });
  return result.node;
}

function slotByKey(nodeKey: string): CharterSlot | undefined {
  return CHARTER_SLOTS.find((slot) => slot.nodeKey === nodeKey);
}

export function inferCharterFromRepo(memory: WorkspaceMemory, team: string, index: RepoIndex): void {
  const architecture = slotByKey("charter:architecture");
  if (architecture === undefined) return;
  const current = activeByKey(memory, architecture.nodeKey);
  if (current !== undefined && !isPlaceholderContent(current.content)) return;
  if (index.packages.length === 0 && index.files.length === 0) return;
  const roles = [
    index.packages.length === 0 ? "" : `Packages: ${index.packages.join(", ")}`,
    index.routes.length === 0 ? "" : `Routes: ${index.routes.slice(0, 8).join(", ")}`,
  ]
    .filter((part) => part !== "")
    .join(". ");
  if (roles === "") return;
  writeCharterSlot(memory, { team, slot: architecture, content: roles, sourceRef: "repo:index" });
}

export function parseCharterUpdate(text: string): { slot: CharterSlot; content: string } | undefined {
  const trimmed = text.trim();
  const patterns: readonly { slot: string; pattern: RegExp }[] = [
    { slot: "charter:product-name", pattern: /(?:actually\s+)?(?:our\s+)?product(?:\s+name)?\s+is\s+(.+)$/i },
    { slot: "charter:product-name", pattern: /(?:change|update|set)\s+(?:the\s+)?product(?:\s+name)?\s+to\s+(.+)$/i },
    { slot: "charter:target-audience", pattern: /(?:change|update|set)\s+(?:the\s+)?target audience\s+to\s+(.+)$/i },
    { slot: "charter:target-audience", pattern: /(?:our\s+)?target audience\s+is\s+(.+)$/i },
    { slot: "charter:mission", pattern: /(?:change|update|set)\s+(?:the\s+)?mission\s+to\s+(.+)$/i },
    { slot: "charter:mission", pattern: /(?:our\s+)?mission\s+is\s+(.+)$/i },
    { slot: "glossary:core", pattern: /(?:change|update|set)\s+(?:the\s+)?(?:domain\s+)?glossary\s+to\s+(.+)$/i },
    { slot: "charter:brand-tokens", pattern: /(?:change|update|set)\s+(?:the\s+)?(?:brand|design)(?:\s+cues)?\s+to\s+(.+)$/i },
    { slot: "charter:architecture", pattern: /(?:change|update|set)\s+(?:the\s+)?(?:repository roles|architecture)\s+to\s+(.+)$/i },
    { slot: "rule:team-boundaries", pattern: /(?:change|update|set)\s+(?:the\s+)?team boundaries\s+to\s+(.+)$/i },
  ];
  for (const item of patterns) {
    const match = item.pattern.exec(trimmed);
    const content = match?.[1]?.trim();
    const slot = slotByKey(item.slot);
    if (slot !== undefined && content !== undefined && content !== "") {
      return { slot, content: normalizedSlotContent(slot.nodeKey, slot.title, content) };
    }
  }
  return undefined;
}

export function inferCharterFromMessage(text: string): { slot: CharterSlot; content: string }[] {
  const found: { slot: CharterSlot; content: string }[] = [];
  const update = parseCharterUpdate(text);
  if (update !== undefined) found.push(update);
  return found;
}

export function charterCard(cardId: string, slot: CharterSlot, pendingRequest?: string): OptionCard {
  return {
    id: cardId,
    title: slot.title,
    prompt: slot.question,
    mode: "single",
    skippable: true,
    openEnded: true,
    purpose: "charter",
    options: ranked([
      { id: "type-answer", label: "I will type the answer", detail: "Write the product fact in chat." },
      { id: "skip-slot", label: "Ask me later", detail: "Leave this placeholder unresolved for now." },
    ]),
    context: {
      slot: slot.nodeKey,
      ...(pendingRequest === undefined || pendingRequest === "" ? {} : { pendingRequest }),
    },
  };
}

export function charterMemoryHints(memory: WorkspaceMemory): { type: string; title: string; content: string }[] {
  return memory
    .listNodes({ status: "active", pageSize: 100 })
    .items.filter((node) => node.type === "ProductCharter" || node.type === "GlossaryTerm" || node.type === "DomainRule")
    .filter((node) => node.nodeKey !== CHARTER_QA_DEFERRED_KEY)
    .filter((node) => !isPlaceholderContent(node.content))
    .map((node) => ({ type: node.type, title: node.title, content: normalizedSlotContent(node.nodeKey, node.title, node.content) }));
}

export function formatCharterContext(hints: readonly { type: string; title: string; content: string }[]): string {
  if (hints.length === 0) return "Every journey for ACn carries @ACn on its test or its describe.";
  return ["Resolved workspace charter:", ...hints.map((node) => `- [${node.type}] ${node.title}: ${node.content}`), "Every journey for ACn carries @ACn on its test or its describe."].join("\n");
}

export function loadResolvedCharter(dataDir: string | undefined): { type: string; title: string; content: string }[] {
  if (dataDir === undefined || dataDir === "") return [];
  const file = join(dataDir, "workspace-memory.sqlite");
  if (!existsSync(file)) return [];
  const memory = openWorkspaceMemory({ dataDir });
  try {
    return charterMemoryHints(memory);
  } finally {
    memory.close();
  }
}

export function writeCharterSnapshot(
  root: string,
  hints: readonly { type: string; title: string; content: string }[],
): string | undefined {
  if (hints.length === 0) return undefined;
  if (!existsSync(root) || !statSync(root).isDirectory()) return undefined;
  const path = join(root, CHARTER_SNAPSHOT);
  mkdirSync(dirname(path), { recursive: true });
  const slots = hints.map((hint) => ({ ...hint, content: normalizedSlotContent("", hint.title, hint.content) }));
  writeFileSync(path, `${JSON.stringify({ slots }, null, 2)}\n`);
  return CHARTER_SNAPSHOT;
}

export function readCharterSnapshot(root: string): { type: string; title: string; content: string }[] {
  const path = join(root, CHARTER_SNAPSHOT);
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { slots?: unknown };
    if (!Array.isArray(parsed.slots)) return [];
    return parsed.slots.flatMap((item) => {
      if (typeof item !== "object" || item === null) return [];
      const slot = item as { type?: unknown; title?: unknown; content?: unknown };
      if (typeof slot.type !== "string" || typeof slot.title !== "string" || typeof slot.content !== "string") return [];
      if (isPlaceholderContent(slot.content)) return [];
      return [{ type: slot.type, title: slot.title, content: normalizedSlotContent("", slot.title, slot.content) }];
    });
  } catch {
    return [];
  }
}

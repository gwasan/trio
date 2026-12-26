import type { MemoryNode, MemoryNodeType, WorkspaceMemory } from "../../team-store/src/workspace-memory.ts";
import type { OptionCard } from "./schema.ts";
import type { RepoIndex } from "./repo-index.ts";

export const CHARTER_PLACEHOLDER = "unset";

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

export function isPlaceholderContent(content: string): boolean {
  const value = content.trim().toLowerCase();
  return value === "" || value === CHARTER_PLACEHOLDER || value === "placeholder" || value === "todo" || value === "tbd" || value === "unconfigured";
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

export function unresolvedCharterSlots(memory: WorkspaceMemory): CharterSlot[] {
  return CHARTER_SLOTS.filter((slot) => {
    const node = activeByKey(memory, slot.nodeKey);
    return node === undefined || isPlaceholderContent(node.content);
  });
}

export function charterQaActive(memory: WorkspaceMemory): boolean {
  return CHARTER_SLOTS.some((slot) => {
    const node = activeByKey(memory, slot.nodeKey);
    return node !== undefined && isPlaceholderContent(node.content);
  });
}

export function writeCharterSlot(
  memory: WorkspaceMemory,
  input: { readonly team: string; readonly slot: CharterSlot; readonly content: string; readonly sourceRef: string },
): MemoryNode {
  const content = input.content.trim();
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
    if (slot !== undefined && content !== undefined && content !== "") return { slot, content };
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
      { id: "type-answer", label: "I will type the answer", detail: "Recommended. Write the product fact in chat." },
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
    .filter((node) => !isPlaceholderContent(node.content))
    .map((node) => ({ type: node.type, title: node.title, content: node.content }));
}

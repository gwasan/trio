export type Intent =
  | { readonly kind: "feature"; readonly request: string }
  | { readonly kind: "custom-bot"; readonly request: string }
  | { readonly kind: "handoff"; readonly request: string; readonly targetTeam?: string }
  | { readonly kind: "remember"; readonly text: string }
  | { readonly kind: "status" }
  | { readonly kind: "chat"; readonly request: string };

const FEATURE = /\b(add|build|create|implement|fix|change|ship|feature|update)\b/i;
const CUSTOM_BOT = /\b(add|create|set up|setup)\b[\s\S]{0,80}\b(bot|specialist|agent)\b/i;
const REMEMBER = /^(remember|note that|keep in mind)\b/i;
const STATUS = /\b(status|progress|what.?s going on|tasks?)\b/i;
const EXPLICIT_HANDOFF =
  /\b(?:write|create|send|raise|open|make|need)\b[\s\S]{0,80}\b(?:cross[- ]team\s+)?(?:handoff|hand[- ]off)\b|\bcross[- ]team handoff\b|^(?:please\s+)?(?:handoff|hand off)\b/i;
const LATER_HANDOFF = /\b(?:later|afterwards|after that)\b/i;
const HANDOFF_ASK =
  /^(?:please\s+)?(?:write|create|send|raise|open|make|need)\b[\s\S]{0,80}\b(?:handoff|hand[- ]off)\b|^(?:please\s+)?(?:handoff|hand off)\b/i;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function configuredHandoffTarget(text: string, teams: readonly string[]): string | undefined {
  const ranked = [...teams].sort((left, right) => right.length - left.length);
  for (const team of ranked) {
    const name = escapeRegExp(team);
    const directed = new RegExp(`\\b(?:to|for|with)\\s+${name}\\b`, "i");
    const namedGroup = new RegExp(
      `\\b(?:to|for|with)\\s+the\\s+${name}(?:\\s+(?:team|squad))?\\b|\\b${name}\\s+(?:team|squad)\\b`,
      "i",
    );
    if (directed.test(text) || namedGroup.test(text)) return team;
  }
  return undefined;
}

function explicitHandoff(text: string): boolean {
  if (!EXPLICIT_HANDOFF.test(text)) return false;
  if (FEATURE.test(text) && LATER_HANDOFF.test(text) && /\b(?:handoff|hand[- ]off)\b/i.test(text)) return false;
  if (FEATURE.test(text) && !HANDOFF_ASK.test(text)) return false;
  return true;
}

export function classifyIntent(message: string, teams: readonly string[] = []): Intent {
  const text = message.trim();
  if (CUSTOM_BOT.test(text)) return { kind: "custom-bot", request: text };
  if (explicitHandoff(text)) {
    const target = configuredHandoffTarget(text, teams);
    return target === undefined ? { kind: "handoff", request: text } : { kind: "handoff", request: text, targetTeam: target };
  }
  if (REMEMBER.test(text)) return { kind: "remember", text: text.replace(REMEMBER, "").trim() || text };
  if (STATUS.test(text) && text.length < 80) return { kind: "status" };
  if (FEATURE.test(text)) return { kind: "feature", request: text };
  return { kind: "chat", request: text };
}

export function acceptanceCriteria(request: string): string[] {
  return [
    `The change matches this request: ${request.slice(0, 180)}`,
    "The product is locally runnable.",
    "Automated tests cover the change.",
    "The change follows Inverse Pyramid discipline: deterministic code, strict schemas, and minimal prose.",
    "A working Dockerfile builds the product.",
    "Automated checks pass on the exact commit.",
    "Quality Assurance records HTTP evidence before merge or deploy.",
  ];
}

export function proposeCustomBot(request: string): {
  id: string;
  role: string;
  skills: string;
  tools: string[];
  triggers: string[];
  limits: string;
} {
  const named = /(?:add|create|set up|setup)\s+(?:a|an)\s+(.+?)\s+bot\b/i.exec(request)?.[1]?.trim();
  const role = named === undefined || named === "" ? "Specialist" : named.replace(/\b\w/g, (ch) => ch.toUpperCase());
  const watches = /\b(incident|alert|reliab|sre|watch)/i.test(request);
  return {
    id: role
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "specialist",
    role: `${role} bot`,
    skills: watches
      ? "Watch incidents, gather evidence, and recommend a fix."
      : `Carry out specialist work for: ${request.slice(0, 160)}`,
    tools: watches ? ["logs", "secret://incident-channel"] : ["secret://github-token"],
    triggers: watches ? ["alert"] : ["chat"],
    limits: "Recommend only. Production changes need a human yes on a card.",
  };
}

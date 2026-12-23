export type Intent =
  | { readonly kind: "feature"; readonly request: string }
  | { readonly kind: "custom-bot"; readonly request: string }
  | { readonly kind: "handoff"; readonly request: string; readonly targetTeam?: string }
  | { readonly kind: "remember"; readonly text: string }
  | { readonly kind: "status" }
  | { readonly kind: "chat"; readonly request: string };

const FEATURE = /\b(add|build|create|implement|fix|change|ship|feature|update)\b/i;
const CUSTOM_BOT = /\b(add|create|set up|setup)\b[\s\S]{0,80}\b(bot|specialist|agent)\b/i;
const HANDOFF = /\b(handoff|hand off|cross[- ]team|dependenc)/i;
const REMEMBER = /^(remember|note that|keep in mind)\b/i;
const STATUS = /\b(status|progress|what.?s going on|tasks?)\b/i;

export function classifyIntent(message: string): Intent {
  const text = message.trim();
  if (CUSTOM_BOT.test(text)) return { kind: "custom-bot", request: text };
  if (HANDOFF.test(text)) {
    const target = /\b(?:to|for|with)\s+([a-z][a-z0-9-]{0,31})\b/.exec(text)?.[1];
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

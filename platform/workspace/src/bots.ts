import type { CustomBot } from "../../team-store/src/index.ts";

export const DEFAULT_BOTS: readonly CustomBot[] = [
  {
    id: "chief-of-staff",
    role: "Chief of Staff",
    skills: "Front door for the team. Drafts plans, asks for decisions, and tracks delivery.",
    tools: ["secret://github-token"],
    triggers: ["chat"],
    limits: "Asks for a human yes before merge, deploy, spend, or cross-team change.",
  },
  {
    id: "engineer",
    role: "Engineer",
    skills: "Implements the approved plan against the team's target repositories and runs checks.",
    tools: ["secret://github-token"],
    triggers: ["dispatch"],
    limits: "Changes only the configured target repositories.",
  },
  {
    id: "quality-assurance",
    role: "Quality Assurance",
    skills: "Independently verifies the exact commit with HTTP and browser evidence.",
    tools: ["env:TRIO_QA_BASE_URL"],
    triggers: ["handoff-from-engineer"],
    limits: "Cannot merge or deploy. Records a pass or fail verdict.",
  },
];

export function botLabel(id: string, custom: readonly CustomBot[]): string {
  const builtIn = DEFAULT_BOTS.find((bot) => bot.id === id);
  if (builtIn !== undefined) return builtIn.role;
  const extra = custom.find((bot) => bot.id === id);
  return extra?.role ?? id;
}

export function knownBotIds(custom: readonly CustomBot[]): readonly string[] {
  return [...DEFAULT_BOTS.map((bot) => bot.id), ...custom.map((bot) => bot.id)];
}

export function slugBotId(role: string): string {
  const slug = role
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (slug === "" || !/^[a-z]/.test(slug)) return "specialist";
  if (DEFAULT_BOTS.some((bot) => bot.id === slug)) return `${slug}-bot`;
  return slug;
}

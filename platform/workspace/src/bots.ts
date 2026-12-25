import type { CustomBot } from "../../team-store/src/index.ts";

export const DEFAULT_BOTS: readonly CustomBot[] = [
  {
    id: "chief-of-staff",
    role: "Chief of Staff",
    skills: "Front door for the team. Drafts plans that keep every product locally runnable, covered by automated tests, Inverse Pyramid, and a working Dockerfile.",
    tools: ["secret://github-token"],
    triggers: ["chat"],
    limits: "Asks for a human yes before merge, deploy, spend, or cross-team change.",
  },
  {
    id: "engineer",
    role: "Engineer",
    skills: "Implements the approved plan against the team's target repositories. Every product stays locally runnable, includes automated tests, follows Inverse Pyramid discipline, and ships a working Dockerfile.",
    tools: ["secret://github-token"],
    triggers: ["dispatch"],
    limits: "Changes only the configured target repositories.",
  },
  {
    id: "quality-assurance",
    role: "Quality Assurance",
    skills: "Independently verifies the exact commit with HTTP and browser evidence, including that the product is locally runnable with automated tests and a Dockerfile.",
    tools: ["env:TRIO_QA_BASE_URL"],
    triggers: ["handoff-from-engineer"],
    limits: "Cannot merge or deploy. Records a pass or fail verdict.",
  },
  {
    id: "compliance-sre",
    role: "Compliance & Site Reliability",
    skills: "Owns production safety: security, dependency, and container scans, audit evidence, load and reliability checks, and post-release monitoring.",
    tools: ["secret://github-token"],
    triggers: ["gate-fail", "release", "deploy", "alert"],
    limits: "Dormant during feature work. Quality Assurance owns functional correctness and user journeys. Cannot weaken org policy baselines.",
  },
];

export function defaultBotsFor(options: { readonly complianceSre?: boolean } = {}): readonly CustomBot[] {
  if (options.complianceSre === false) return DEFAULT_BOTS.filter((bot) => bot.id !== "compliance-sre");
  return DEFAULT_BOTS;
}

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

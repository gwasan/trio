import type { OptionCard } from "./schema.ts";

function ranked(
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

export function planCard(
  cardId: string,
  request: string,
  criteria: readonly string[],
  extra: {
    readonly engineeringBrief?: string;
    readonly acceptance?: unknown;
    readonly files?: readonly string[];
    readonly contracts?: readonly string[];
    readonly targetProductId?: string;
    readonly targetRepo?: string;
  } = {},
): OptionCard {
  return {
    id: cardId,
    title: "Plan ready",
    prompt: "Approve this plan to start the build, or pick another path.",
    mode: "single",
    skippable: true,
    openEnded: true,
    purpose: "plan",
    options: ranked([
      { id: "approve-build", label: "Approve and build", detail: "Dispatch Engineer, then Quality Assurance." },
      { id: "adjust-scope", label: "Adjust scope", detail: "Keep chatting to narrow or widen the request." },
      { id: "hold", label: "Hold for now", detail: "Save the plan without starting work." },
    ]),
    context: {
      request,
      humanGoal: request,
      criteria,
      ...(extra.engineeringBrief === undefined ? {} : { engineeringBrief: extra.engineeringBrief }),
      ...(extra.acceptance === undefined ? {} : { acceptance: extra.acceptance }),
      ...(extra.files === undefined ? {} : { files: extra.files }),
      ...(extra.contracts === undefined ? {} : { contracts: extra.contracts }),
      ...(extra.targetProductId === undefined ? {} : { targetProductId: extra.targetProductId }),
      ...(extra.targetRepo === undefined ? {} : { targetRepo: extra.targetRepo }),
    },
  };
}

export function customBotCard(cardId: string, setup: Record<string, unknown>): OptionCard {
  return {
    id: cardId,
    title: "Custom bot setup",
    prompt: "Confirm the five-part setup: role, skills, tools, triggers, and limits.",
    mode: "single",
    skippable: true,
    openEnded: false,
    purpose: "custom-bot",
    options: ranked([
      { id: "approve-bot", label: "Approve and add bot", detail: "Persist this bot in this team only." },
      { id: "revise-bot", label: "Revise setup", detail: "Describe the change in chat." },
      { id: "cancel-bot", label: "Cancel", detail: "Do not add a bot." },
    ]),
    context: setup,
  };
}

export function handoffCard(cardId: string, draft: Record<string, unknown>): OptionCard {
  return {
    id: cardId,
    title: "Cross-team handoff",
    prompt: "Write a handoff issue. Team chats stay isolated.",
    mode: "single",
    skippable: true,
    openEnded: false,
    purpose: "handoff",
    options: ranked([
      { id: "approve-handoff", label: "Create written handoff", detail: "Record an auditable issue." },
      { id: "revise-handoff", label: "Revise handoff", detail: "Change the target team or contract." },
      { id: "cancel-handoff", label: "Cancel", detail: "Do not open a handoff." },
    ]),
    context: draft,
  };
}

export function deployCard(cardId: string, taskId: string): OptionCard {
  return {
    id: cardId,
    title: "Quality Assurance passed",
    prompt: "Merge and deploy this change, or hold it.",
    mode: "single",
    skippable: true,
    openEnded: false,
    purpose: "deploy",
    options: ranked([
      { id: "merge-deploy", label: "Merge and deploy", detail: "QA evidence is recorded." },
      { id: "hold-release", label: "Hold release", detail: "Keep the pull request open." },
    ]),
    context: { taskId },
  };
}

export function steppedCard(cardId: string, request: string): OptionCard {
  return {
    id: cardId,
    title: "Adjust scope",
    prompt: "Answer both steps, then continue.",
    mode: "stepped",
    skippable: true,
    openEnded: true,
    purpose: "scope",
    options: ranked([{ id: "continue", label: "Continue" }]),
    steps: [
      {
        id: "priority",
        prompt: "What should we protect first?",
        options: ranked([
          { id: "customer", label: "Customer outcome" },
          { id: "speed", label: "Ship speed" },
        ]),
      },
      {
        id: "risk",
        prompt: "How should we treat risk?",
        options: ranked([
          { id: "safe", label: "Prefer the safer change" },
          { id: "bold", label: "Accept a larger change" },
        ]),
      },
    ],
    context: { request },
  };
}

export function handoffTargetCard(cardId: string, summary: string): OptionCard {
  return {
    id: cardId,
    title: "Name the other team",
    prompt: "Which team should receive this written handoff?",
    mode: "single",
    skippable: true,
    openEnded: true,
    purpose: "handoff",
    options: ranked([{ id: "need-target", label: "I will name the team", detail: "Type the team id in the custom answer." }]),
    context: { summary, needsTarget: true },
  };
}

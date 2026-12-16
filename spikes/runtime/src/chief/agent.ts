import type { LlmAgent } from "@google/adk";

import { createAdkChief, type DraftBox, type SpecDraft } from "@trio/agent-runtime";

import type { TeamMemory } from "../memory.js";
import { BedrockLlm } from "../model/bedrock-llm.js";
import { ModelAdapter } from "../model/adapter.js";
import { validateChecks, type AcceptanceCheck } from "../work-item.js";

export type { DraftBox, SpecDraft };

const requestName = /\b[A-Za-z][a-z0-9]*[A-Z][A-Za-z0-9]*\b/g;
const requestLimit = /\bwhole number of cents\b|\b\d{1,3}(?:,\d{3})+\b|\b\d+(?:_\d+)+\b/g;

function unique(matches: RegExpMatchArray | null): string[] {
  return [...new Set(matches ?? [])];
}

/** Names and limits in the request, in order, each kept once. */
export function requestConstraints(request: string): string[] {
  return [...unique(request.match(requestName)), ...unique(request.match(requestLimit))];
}

/**
 * Each name and limit from the request must appear, unchanged, in a check.
 * A renamed identifier or a dropped limit fails the draft.
 */
export function lostRequestConstraints(request: string, checks: readonly Pick<AcceptanceCheck, "says">[]): string[] {
  const said = checks.map((check) => check.says).join("\n");
  return requestConstraints(request).filter((constraint) => !said.includes(constraint));
}

/**
 * The chief of staff lives in the platform runtime package. This binds the
 * configured model and this team's memory to that agent.
 */
export function createChiefAgent(options: {
  team: string;
  adapter: ModelAdapter;
  memory: TeamMemory;
  drafts: DraftBox;
  sleep: (ms: number) => Promise<void>;
  request?: string;
}) {
  return createAdkChief({
    team: options.team,
    model: new BedrockLlm(options.adapter, options.sleep),
    memory: options.memory,
    drafts: options.drafts,
    validate: validateChecks,
    lost: lostRequestConstraints,
    ...(options.request !== undefined ? { request: options.request } : {}),
  }) as LlmAgent;
}

export { runChiefTurn } from "@trio/agent-runtime";

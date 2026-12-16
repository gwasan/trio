/**
 * The work state machine. Types are derived from `moveRules`.
 * `config/transitions.yaml` is the list of states, moves, and the retry
 * limit. The gate diffs this file against that list and fails when they differ.
 */

export const states = [
  "requested",
  "spec-drafted",
  "waiting-owner-yes",
  "building",
  "gate-checks",
  "testing",
  "waiting-deploy-yes",
  "deployed",
  "verified",
  "escalated",
  "cancelled",
] as const;

export type State = (typeof states)[number];

export const defaultRetryLimit = 2;
export const retryLimitMin = 0;
export const retryLimitMax = 3;

export const mermaidNames = {
  requested: "Requested",
  "spec-drafted": "SpecDrafted",
  "waiting-owner-yes": "WaitingOwnerYes",
  building: "Building",
  "gate-checks": "GateChecks",
  testing: "Testing",
  "waiting-deploy-yes": "WaitingDeployYes",
  deployed: "Deployed",
  verified: "Verified",
  escalated: "Escalated",
  cancelled: "Cancelled",
} as const satisfies Record<State, string>;

const whens = [
  "always",
  "retries-left",
  "retry-limit-reached",
  "owner-no",
  "reset-retries",
  "production-fail",
] as const;

export type When = (typeof whens)[number];

type RuleShape = {
  readonly from: State;
  readonly to: State;
  readonly when: When;
};

export const moveRules = [
  { from: "requested", to: "spec-drafted", when: "always" },
  { from: "requested", to: "cancelled", when: "always" },
  { from: "spec-drafted", to: "waiting-owner-yes", when: "always" },
  { from: "spec-drafted", to: "cancelled", when: "always" },
  { from: "waiting-owner-yes", to: "building", when: "always" },
  { from: "waiting-owner-yes", to: "spec-drafted", when: "always" },
  { from: "waiting-owner-yes", to: "cancelled", when: "always" },
  { from: "building", to: "gate-checks", when: "always" },
  { from: "building", to: "cancelled", when: "always" },
  { from: "gate-checks", to: "testing", when: "always" },
  { from: "gate-checks", to: "building", when: "retries-left" },
  { from: "gate-checks", to: "escalated", when: "retry-limit-reached" },
  { from: "gate-checks", to: "cancelled", when: "always" },
  { from: "testing", to: "waiting-deploy-yes", when: "always" },
  { from: "testing", to: "building", when: "retries-left" },
  { from: "testing", to: "escalated", when: "retry-limit-reached" },
  { from: "testing", to: "cancelled", when: "always" },
  { from: "waiting-deploy-yes", to: "deployed", when: "always" },
  { from: "waiting-deploy-yes", to: "building", when: "owner-no" },
  { from: "waiting-deploy-yes", to: "cancelled", when: "always" },
  { from: "deployed", to: "verified", when: "always" },
  { from: "deployed", to: "escalated", when: "production-fail" },
  { from: "escalated", to: "building", when: "reset-retries" },
  { from: "escalated", to: "cancelled", when: "always" },
] as const satisfies readonly RuleShape[];

export type MoveRule = (typeof moveRules)[number];

export type TargetsFor<S extends State> = Extract<MoveRule, { readonly from: S }>["to"];

export type WorkItem = {
  readonly identifier: string;
  readonly team: string;
  readonly state: State;
  readonly retries: number;
  readonly stalled: boolean;
};

export class IllegalTransitionError extends Error {
  constructor(from: string, to: string) {
    super(
      `Illegal transition ${from} -> ${to}. Fix: use only a move listed in platform/agent-runtime/src/state-machine.ts and config/transitions.yaml.`,
    );
    this.name = "IllegalTransitionError";
  }
}

export class TransitionConditionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransitionConditionError";
  }
}

export function isState(value: string): value is State {
  return (states as readonly string[]).includes(value);
}

function assertRetryLimit(retryLimit: number): void {
  if (!Number.isInteger(retryLimit) || retryLimit < retryLimitMin || retryLimit > retryLimitMax) {
    throw new TransitionConditionError(
      `Fix: state_machine.retry_limit must be an integer from ${retryLimitMin} to ${retryLimitMax}. Received ${retryLimit}.`,
    );
  }
}

export function applyMove(item: WorkItem, to: string, retryLimit: number = defaultRetryLimit): WorkItem {
  assertRetryLimit(retryLimit);
  if (!Number.isInteger(item.retries) || item.retries < 0 || item.retries > retryLimit) {
    throw new TransitionConditionError(
      `Fix: retries must be an integer from 0 to the limit (${retryLimit}). Received ${item.retries}.`,
    );
  }
  if (!isState(item.state) || !isState(to)) {
    throw new IllegalTransitionError(item.state, to);
  }

  const rule = moveRules.find((candidate) => candidate.from === item.state && candidate.to === to);
  if (rule === undefined) {
    throw new IllegalTransitionError(item.state, to);
  }

  if (rule.when === "retries-left") {
    if (item.retries >= retryLimit) {
      throw new TransitionConditionError(
        `Fix: ${item.state} moves to ${to} only while retries (${item.retries}) are below the limit (${retryLimit}). At the limit the move is escalated.`,
      );
    }
    return { ...item, state: to, retries: item.retries + 1 };
  }

  if (rule.when === "retry-limit-reached") {
    if (item.retries < retryLimit) {
      throw new TransitionConditionError(
        `Fix: ${item.state} moves to escalated only when retries (${item.retries}) have reached the limit (${retryLimit}). While retries remain, the move is back to building.`,
      );
    }
    return { ...item, state: to, retries: item.retries };
  }

  if (rule.when === "reset-retries") {
    return { ...item, state: to, retries: 0 };
  }

  return { ...item, state: to };
}

export function move<S extends State>(
  item: WorkItem & { readonly state: S },
  to: TargetsFor<S>,
  retryLimit: number = defaultRetryLimit,
): WorkItem & { readonly state: TargetsFor<S> } {
  const next = applyMove(item, to, retryLimit);
  return next as WorkItem & { readonly state: TargetsFor<S> };
}

export type MermaidEdge = { readonly from: string; readonly to: string };

export function mermaidEdges(spec: string): readonly MermaidEdge[] {
  const block = spec.match(/```mermaid\r?\n([\s\S]*?)```/);
  const body = block?.[1];
  if (body === undefined || !body.includes("stateDiagram-v2")) {
    throw new Error("Fix: specs/platform/2026-12-16-prototype-design.md is missing the stateDiagram-v2 block.");
  }
  const edges: MermaidEdge[] = [];
  for (const line of body.split("\n")) {
    const match = line.trim().match(/^(\S+)\s+-->\s+(\S+?)(?::|\s|$)/);
    const from = match?.[1];
    const to = match?.[2];
    if (from === undefined || to === undefined) continue;
    if (from === "[*]" || to === "[*]") continue;
    edges.push({ from, to });
  }
  return edges;
}

const stateByMermaidName = new Map<string, State>(
  states.map((state) => [mermaidNames[state], state]),
);

export function stateFromMermaidName(name: string): State {
  const state = stateByMermaidName.get(name);
  if (state === undefined) {
    throw new Error(
      `Fix: Mermaid state ${name} is not one of the 11 states in platform/agent-runtime/src/state-machine.ts.`,
    );
  }
  return state;
}

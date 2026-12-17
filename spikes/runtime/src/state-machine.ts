/**
 * Work-item states and moves. The names are the PascalCase form of
 * config/transitions.yaml. That file is the list. The gate diffs this
 * table against it and fails when they differ.
 */

import { readAt } from "./scheduler.js";

export const STATES = [
  "Requested",
  "SpecDrafted",
  "WaitingOwnerYes",
  "Building",
  "GateChecks",
  "Testing",
  "WaitingDeployYes",
  "Deployed",
  "Verified",
  "Escalated",
  "Cancelled",
] as const;

export type WorkState = (typeof STATES)[number];

export const TRANSITIONS: Record<WorkState, readonly WorkState[]> = {
  Requested: ["SpecDrafted", "Cancelled"],
  SpecDrafted: ["WaitingOwnerYes", "Cancelled"],
  WaitingOwnerYes: ["Building", "SpecDrafted", "Cancelled"],
  Building: ["GateChecks", "Cancelled"],
  GateChecks: ["Testing", "Building", "Escalated", "Cancelled"],
  Testing: ["WaitingDeployYes", "Building", "Escalated", "Cancelled"],
  WaitingDeployYes: ["Deployed", "Building", "Cancelled"],
  Deployed: ["Verified", "Escalated"],
  Verified: [],
  Escalated: ["Building", "Cancelled"],
  Cancelled: [],
};

export type Trigger =
  | "draft_spec"
  | "submit_spec"
  | "owner_yes_spec"
  | "owner_no_spec"
  | "open_build_pr"
  | "gate_pass"
  | "gate_fail"
  | "tester_pass"
  | "tester_fail"
  | "owner_yes_deploy"
  | "owner_no_deploy"
  | "production_pass"
  | "production_fail"
  | "send_back"
  | "cancel";

export interface SeeClause {
  text?: string;
  role?: string;
  name?: string;
}

export interface AcceptanceCheck {
  number: number;
  says: string;
  test: string;
  /** Required by spec.schema.json. Omitted by the model tool, and written as false. */
  screen?: boolean;
  path?: string;
  see?: SeeClause[];
}

export interface FailureCounts {
  chief_of_staff: number;
  engineer: number;
  tester: number;
}

export interface WorkItem {
  identifier: string;
  team: string;
  name: string;
  state: WorkState;
  retryCount: number;
  stalled: boolean;
  why: string;
  checks: AcceptanceCheck[];
  checksLocked: boolean;
  checkFailures?: FailureCounts;
  branch?: string;
  pullRequest?: string;
  commit?: string;
  verdict?: "pass" | "fail";
  evidence?: string[];
}

export class IllegalMoveError extends Error {
  readonly from: WorkState;
  readonly to: WorkState;

  constructor(from: WorkState, to: WorkState) {
    super(`Refused move ${from} -> ${to}`);
    this.name = "IllegalMoveError";
    this.from = from;
    this.to = to;
  }
}

export function isWorkState(value: string): value is WorkState {
  return (STATES as readonly string[]).includes(value);
}

export function tryMove(from: WorkState, to: WorkState): boolean {
  return readAt<readonly WorkState[]>(TRANSITIONS, from)?.includes(to) ?? false;
}

export function transitionCount(): number {
  return STATES.reduce((sum, state) => sum + (readAt<readonly WorkState[]>(TRANSITIONS, state)?.length ?? 0), 0);
}

const TRIGGERS_FROM: Record<WorkState, readonly Trigger[]> = {
  Requested: ["draft_spec", "cancel"],
  SpecDrafted: ["submit_spec", "cancel"],
  WaitingOwnerYes: ["owner_yes_spec", "owner_no_spec", "cancel"],
  Building: ["open_build_pr", "cancel"],
  GateChecks: ["gate_pass", "gate_fail", "cancel"],
  Testing: ["tester_pass", "tester_fail", "cancel"],
  WaitingDeployYes: ["owner_yes_deploy", "owner_no_deploy", "cancel"],
  Deployed: ["production_pass", "production_fail"],
  Verified: [],
  Escalated: ["send_back", "cancel"],
  Cancelled: [],
};

export function assertRetryLimit(retryLimit: number): void {
  if (!Number.isInteger(retryLimit) || retryLimit < 0 || retryLimit > 3) {
    throw new Error(`retry_limit must be an integer from 0 to 3, got ${retryLimit}`);
  }
}

/**
 * One counter per work item. A gate or tester failure increments it when
 * the counter is still under the limit, and goes to Escalated when the
 * counter is already at the limit. Owner "no" at deploy does not increment.
 * A failed production check goes straight to Escalated. Sending the item
 * back from Escalated resets the counter to 0.
 */
export function move(item: WorkItem, trigger: Trigger, retryLimit: number): WorkItem {
  assertRetryLimit(retryLimit);
  const from = item.state;
  if (!(readAt<readonly Trigger[]>(TRIGGERS_FROM, from)?.includes(trigger) ?? false)) {
    throw new IllegalMoveError(from, from);
  }
  let to: WorkState;
  let retryCount = item.retryCount;

  switch (trigger) {
    case "draft_spec":
      to = "SpecDrafted";
      break;
    case "submit_spec":
      to = "WaitingOwnerYes";
      break;
    case "owner_yes_spec":
      to = "Building";
      break;
    case "owner_no_spec":
      to = "SpecDrafted";
      break;
    case "open_build_pr":
      to = "GateChecks";
      break;
    case "gate_pass":
      to = "Testing";
      break;
    case "gate_fail":
    case "tester_fail":
      if (item.retryCount >= retryLimit) {
        to = "Escalated";
      } else {
        to = "Building";
        retryCount = item.retryCount + 1;
      }
      break;
    case "tester_pass":
      to = "WaitingDeployYes";
      break;
    case "owner_yes_deploy":
      to = "Deployed";
      break;
    case "owner_no_deploy":
      to = "Building";
      break;
    case "production_pass":
      to = "Verified";
      break;
    case "production_fail":
      to = "Escalated";
      break;
    case "send_back":
      to = "Building";
      retryCount = 0;
      break;
    case "cancel":
      to = "Cancelled";
      break;
    default: {
      const never: never = trigger;
      throw new Error(`Unknown trigger ${String(never)}`);
    }
  }

  if (!tryMove(from, to)) {
    throw new IllegalMoveError(from, to);
  }

  const checksLocked =
    item.checksLocked || (from === "WaitingOwnerYes" && to === "Building");

  return {
    ...item,
    checks: item.checks.map((check) => ({ ...check })),
    checkFailures: item.checkFailures ? { ...item.checkFailures } : undefined,
    state: to,
    retryCount,
    checksLocked,
    stalled: false,
  };
}

export function markStalled(item: WorkItem): WorkItem {
  return { ...item, checks: item.checks.map((check) => ({ ...check })), stalled: true };
}

export function moveMessage(identifier: string, from: WorkState, to: WorkState): string {
  return `move ${identifier}: ${from} -> ${to}`;
}

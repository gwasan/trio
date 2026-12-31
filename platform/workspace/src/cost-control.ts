import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { COST_CAP_MESSAGE, costCapReached, costControlDir, markCostCapReached, writeCostFile } from "../../model-provider/src/cost-budget.ts";
import { deliveryStampProblem } from "./gate-stamp.ts";

export { COST_CAP_MESSAGE, costCapReached, markCostCapReached };

export type CostPhase = "builder" | "evaluating" | "delivering" | "idle";
export type CostState = { readonly phase: CostPhase; readonly checkout: string; readonly stamped: boolean };

export function readCostPhase(): CostState | undefined {
  const dir = costControlDir();
  if (dir === undefined) return undefined;
  try {
    return JSON.parse(readFileSync(join(dir, "phase.json"), "utf8")) as CostState;
  } catch {
    return undefined;
  }
}

export function setCostPhase(phase: CostPhase, checkout = ""): void {
  const dir = costControlDir();
  if (dir === undefined) return;
  mkdirSync(dir, { recursive: true });
  const previous = readCostPhase();
  let stamped = false;
  if (checkout !== "" && (phase === "evaluating" || phase === "delivering")) {
    const continuing = previous !== undefined && previous.checkout === checkout && (previous.phase === "evaluating" || previous.phase === "delivering");
    stamped = continuing ? previous.stamped : deliveryStampProblem(checkout) === undefined;
  }
  if (previous !== undefined && previous.phase === phase && previous.checkout === checkout && previous.stamped === stamped) return;
  writeCostFile(join(dir, "phase.json"), { phase, checkout, stamped, updatedAt: new Date().toISOString() });
}

export function costProtected(): boolean {
  const state = readCostPhase();
  return state !== undefined && state.stamped && (state.phase === "evaluating" || state.phase === "delivering");
}

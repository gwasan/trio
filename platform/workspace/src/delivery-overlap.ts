import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type DeliveryGoalRecord = {
  readonly goal: string;
  readonly state: "open" | "closed" | "merged";
  readonly pullUrl?: string;
  readonly reason?: string;
};

const FILE = "delivery-goals.json";

export function normalizeGoal(goal: string): string {
  return goal.replace(/\s+/g, " ").trim().slice(0, 120);
}

export function readDeliveryGoals(teamDir: string): DeliveryGoalRecord[] {
  const path = join(teamDir, FILE);
  if (!existsSync(path)) return [];
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { deliveries?: DeliveryGoalRecord[] };
  if (!Array.isArray(parsed.deliveries)) throw new Error("Fix: the delivery record cannot be read.");
  return parsed.deliveries;
}

function writeDeliveryGoals(teamDir: string, deliveries: readonly DeliveryGoalRecord[]): void {
  mkdirSync(teamDir, { recursive: true });
  writeFileSync(join(teamDir, FILE), JSON.stringify({ deliveries }, null, 2) + "\n");
}

export function overlappingDeliveryProblem(teamDir: string, goal: string): string | undefined {
  const key = normalizeGoal(goal);
  const open = readDeliveryGoals(teamDir).find((item) => normalizeGoal(item.goal) === key && item.state === "open" && item.pullUrl !== undefined && item.pullUrl !== "");
  if (open === undefined) return undefined;
  return "Fix: an earlier delivery of this goal is still open or unresolved. Pull request: " + String(open.pullUrl) + ". Close it with a recorded reason before starting another delivery of the same goal.";
}

export function recordOpenDelivery(teamDir: string, goal: string, pullUrl: string): void {
  if (pullUrl === "") return;
  const key = normalizeGoal(goal);
  const deliveries = readDeliveryGoals(teamDir).filter((item) => !(item.state === "open" && item.pullUrl === pullUrl));
  deliveries.push({ goal: key, state: "open", pullUrl });
  writeDeliveryGoals(teamDir, deliveries);
}

export function closeDeliveryWithReason(teamDir: string, goal: string, reason: string, pullUrl?: string): DeliveryGoalRecord | undefined {
  const trimmed = reason.trim();
  if (trimmed === "") return undefined;
  const key = normalizeGoal(goal);
  const deliveries = readDeliveryGoals(teamDir);
  const index = deliveries.findIndex((item) => item.state === "open" && (
    pullUrl !== undefined && item.pullUrl !== undefined
      ? item.pullUrl === pullUrl
      : normalizeGoal(item.goal) === key
  ));
  if (index < 0) {
    if (pullUrl === undefined || pullUrl === "") return undefined;
    const closed: DeliveryGoalRecord = { goal: key === "" ? pullUrl : key, state: "closed", pullUrl, reason: trimmed };
    deliveries.push(closed);
    writeDeliveryGoals(teamDir, deliveries);
    return closed;
  }
  const current = deliveries[index]!;
  const closed: DeliveryGoalRecord = { ...current, state: "closed", reason: trimmed, ...(pullUrl === undefined ? {} : { pullUrl }) };
  deliveries[index] = closed;
  writeDeliveryGoals(teamDir, deliveries);
  return closed;
}

export function markDeliveryMerged(teamDir: string, pullUrl: string): void {
  if (pullUrl === "") return;
  const current = readDeliveryGoals(teamDir);
  if (!current.some((item) => item.pullUrl === pullUrl && item.state === "open")) return;
  const deliveries = current.map((item) => item.pullUrl === pullUrl && item.state === "open" ? { ...item, state: "merged" as const } : item);
  writeDeliveryGoals(teamDir, deliveries);
}

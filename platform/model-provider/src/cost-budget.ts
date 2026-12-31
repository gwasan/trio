import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type ModelBudget = {
  readonly attemptCapUsd: number;
  readonly totalCapUsd: number;
  readonly previousSpendUsd: number;
  readonly inputPerMillion: number;
  readonly outputPerMillion: number;
  readonly cachedInputPerMillion?: number;
  readonly reserveUsd?: number;
  readonly database: string;
  readonly baselineRow?: number;
};

export type ModelUsage = {
  readonly steps: number;
  readonly input: number;
  readonly output: number;
  readonly reasoning: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
};

export const COST_CAP_MESSAGE = "Fix: the cost cap was reached before another model call could start.";

export function costControlDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const dir = (env.TRIO_COST_CONTROL_DIR ?? "").trim();
  return dir === "" ? undefined : dir;
}

export function writeCostFile(path: string, value: unknown): void {
  const temporary = path + "." + String(process.pid) + ".tmp";
  writeFileSync(temporary, JSON.stringify(value) + "\n");
  renameSync(temporary, path);
}

export function readModelUsage(database: string, baselineRow = 0): ModelUsage {
  const usage = { steps: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  if (!existsSync(database)) return usage;
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const rows = db.prepare("select data from part where rowid > ? order by rowid asc").all(baselineRow) as { data: string }[];
    for (const row of rows) {
      let part: { type?: string; tokens?: { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } } };
      try {
        part = JSON.parse(row.data) as typeof part;
      } catch {
        continue;
      }
      if (part.type !== "step-finish") continue;
      const tokens = part.tokens ?? {};
      usage.steps += 1;
      usage.input += tokens.input ?? 0;
      usage.output += tokens.output ?? 0;
      usage.reasoning += tokens.reasoning ?? 0;
      usage.cacheRead += tokens.cache?.read ?? 0;
      usage.cacheWrite += tokens.cache?.write ?? 0;
    }
  } finally {
    db.close();
  }
  return usage;
}

export function modelUsageCost(usage: ModelUsage, budget: ModelBudget): number {
  const cached = budget.cachedInputPerMillion;
  const input = cached !== undefined && usage.cacheRead > 0
    ? usage.input * budget.inputPerMillion + usage.cacheRead * cached + usage.cacheWrite * budget.inputPerMillion
    : (usage.input + usage.cacheRead + usage.cacheWrite) * budget.inputPerMillion;
  return (input + (usage.output + usage.reasoning) * budget.outputPerMillion) / 1_000_000;
}

export function budgetReached(usage: ModelUsage, budget: ModelBudget): boolean {
  const cost = modelUsageCost(usage, budget);
  const reserve = budget.reserveUsd ?? 0;
  return cost >= budget.attemptCapUsd - reserve || cost + budget.previousSpendUsd >= budget.totalCapUsd - reserve;
}

export function markCostCapReached(reason = COST_CAP_MESSAGE): void {
  const dir = costControlDir();
  if (dir === undefined) return;
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "cap-reached.json");
  if (!existsSync(path)) writeCostFile(path, { reason, updatedAt: new Date().toISOString() });
}

export function costCapReached(): boolean {
  const dir = costControlDir();
  if (dir === undefined) return false;
  if (existsSync(join(dir, "cap-reached.json"))) return true;
  const config = join(dir, "budget.json");
  if (!existsSync(config)) return false;
  const budget = JSON.parse(readFileSync(config, "utf8")) as ModelBudget;
  let usage: ModelUsage;
  try {
    usage = readModelUsage(budget.database, budget.baselineRow ?? 0);
  } catch {
    return budgetReached({ steps: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, budget);
  }
  if (!budgetReached(usage, budget)) return false;
  markCostCapReached();
  return true;
}

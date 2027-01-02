import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type TokenRates = {
  readonly inputPerMillion: number;
  readonly outputPerMillion: number;
  readonly cachedInputPerMillion?: number;
};

export type ModelBudget = TokenRates & {
  readonly attemptCapUsd: number;
  readonly totalCapUsd: number;
  readonly previousSpendUsd: number;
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

export type AttemptSelection = TokenRates & {
  readonly model: string;
  readonly reason: string;
  readonly attemptCapUsd: number;
  readonly totalCapUsd: number;
  readonly budgetKey: string;
  readonly previousKey: string;
  readonly startUsage: ModelUsage;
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

export function modelUsageCost(usage: ModelUsage, rates: TokenRates): number {
  const cached = rates.cachedInputPerMillion;
  const input = cached !== undefined && usage.cacheRead > 0
    ? usage.input * rates.inputPerMillion + usage.cacheRead * cached + usage.cacheWrite * rates.inputPerMillion
    : (usage.input + usage.cacheRead + usage.cacheWrite) * rates.inputPerMillion;
  return (input + (usage.output + usage.reasoning) * rates.outputPerMillion) / 1_000_000;
}

export function budgetKey(budget: ModelBudget): string {
  return JSON.stringify([budget.database, budget.baselineRow ?? 0, budget.previousSpendUsd]);
}

export function writeAttemptSelection(dir: string, selection: AttemptSelection): void {
  writeCostFile(join(dir, "model-selection.json"), selection);
}

export function readAttemptSelection(dir: string, budget: ModelBudget): AttemptSelection | undefined {
  const file = join(dir, "model-selection.json");
  if (!existsSync(file)) return undefined;
  try {
    const selection = JSON.parse(readFileSync(file, "utf8")) as AttemptSelection;
    return selection.budgetKey === budgetKey(budget) ? selection : undefined;
  } catch {
    return undefined;
  }
}

function usageSince(usage: ModelUsage, start: ModelUsage): ModelUsage {
  return {
    steps: Math.max(0, usage.steps - start.steps),
    input: Math.max(0, usage.input - start.input),
    output: Math.max(0, usage.output - start.output),
    reasoning: Math.max(0, usage.reasoning - start.reasoning),
    cacheRead: Math.max(0, usage.cacheRead - start.cacheRead),
    cacheWrite: Math.max(0, usage.cacheWrite - start.cacheWrite),
  };
}

export function budgetReached(usage: ModelUsage, budget: ModelBudget, selection?: AttemptSelection): boolean {
  const reserve = budget.reserveUsd ?? 0;
  if (selection !== undefined) {
    const attempt = modelUsageCost(usageSince(usage, selection.startUsage), selection);
    const spent = budget.previousSpendUsd + modelUsageCost(selection.startUsage, budget) + attempt;
    return attempt >= selection.attemptCapUsd - reserve || spent >= Math.min(selection.totalCapUsd, budget.totalCapUsd) - reserve;
  }
  const cost = modelUsageCost(usage, budget);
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
  const selection = readAttemptSelection(dir, budget);
  let usage: ModelUsage;
  try {
    usage = readModelUsage(budget.database, budget.baselineRow ?? 0);
  } catch {
    return budgetReached({ steps: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, budget, selection);
  }
  if (!budgetReached(usage, budget, selection)) return false;
  markCostCapReached();
  return true;
}

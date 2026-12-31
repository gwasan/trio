import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { costControlDir, modelUsageCost, readModelUsage, type ModelBudget } from "../../model-provider/src/cost-budget.ts";

export type LoopHealthRecord = {
  readonly trajectoryPath: string;
  readonly attempt: number;
  readonly costUsd: number | null;
  readonly tokens: { readonly input: number; readonly output: number; readonly reasoning: number; readonly cacheRead: number; readonly cacheWrite: number } | null;
  readonly gateResult: "pass" | "fail";
  readonly proofResult: "pass" | "fail" | "not-run";
  readonly humanCatches: readonly string[];
  readonly recordedAt: string;
};

function roots(teamDir: string): string[] {
  return [join(teamDir, "loop-health"), join(teamDir, "evidence", "loop-health")];
}

function budget(): ModelBudget | undefined {
  const dir = costControlDir();
  if (dir === undefined) return undefined;
  const file = join(dir, "budget.json");
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as ModelBudget;
  } catch {
    return undefined;
  }
}

function trajectoryDatabase(): string | undefined {
  const configured = budget()?.database;
  if (configured !== undefined && existsSync(configured)) return configured;
  const home = process.env.HOME ?? "";
  const fallback = join(home, ".local/share/opencode/opencode.db");
  return existsSync(fallback) ? fallback : undefined;
}

function saveTrajectory(teamDir: string, attempt: number, output: string): string {
  const dir = join(teamDir, "loop-health", "trajectories");
  mkdirSync(dir, { recursive: true });
  const target = join(dir, "attempt-" + String(attempt) + ".json");
  const database = trajectoryDatabase();
  if (database !== undefined) {
    try {
      const db = new DatabaseSync(database, { readOnly: true });
      try {
        const sessions = db.prepare("select id, directory, title, cost, tokens_input, tokens_output, time_created from session order by time_created asc").all();
        const messages = db.prepare("select id, session_id, data from message order by time_created asc").all();
        const parts = db.prepare("select id, session_id, message_id, data from part order by rowid asc").all();
        writeFileSync(target, JSON.stringify({ source: database, sessions, messages, parts }, null, 2) + "\n");
      } finally {
        db.close();
      }
      const evidence = join(teamDir, "evidence", "loop-health", "trajectories");
      mkdirSync(evidence, { recursive: true });
      copyFileSync(target, join(evidence, "attempt-" + String(attempt) + ".json"));
      return target;
    } catch {
      writeFileSync(target, JSON.stringify({ source: "builder-output", output }) + "\n");
    }
  } else {
    writeFileSync(target, JSON.stringify({ source: "builder-output", output }) + "\n");
  }
  const evidence = join(teamDir, "evidence", "loop-health", "trajectories");
  mkdirSync(evidence, { recursive: true });
  copyFileSync(target, join(evidence, "attempt-" + String(attempt) + ".json"));
  return target;
}

function usageSnapshot(): { costUsd: number | null; tokens: LoopHealthRecord["tokens"] } {
  const modelBudget = budget();
  if (modelBudget === undefined) return { costUsd: null, tokens: null };
  try {
    const usage = readModelUsage(modelBudget.database, modelBudget.baselineRow ?? 0);
    return {
      costUsd: modelUsageCost(usage, modelBudget),
      tokens: { input: usage.input, output: usage.output, reasoning: usage.reasoning, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite },
    };
  } catch {
    return { costUsd: null, tokens: null };
  }
}

export function recordLoopHealthAttempt(input: {
  readonly teamDir: string;
  readonly attempt: number;
  readonly gateOk: boolean;
  readonly output: string;
}): LoopHealthRecord {
  const usage = usageSnapshot();
  const record: LoopHealthRecord = {
    trajectoryPath: saveTrajectory(input.teamDir, input.attempt, input.output),
    attempt: input.attempt,
    costUsd: usage.costUsd,
    tokens: usage.tokens,
    gateResult: input.gateOk ? "pass" : "fail",
    proofResult: "not-run",
    humanCatches: [],
    recordedAt: new Date().toISOString(),
  };
  for (const dir of roots(input.teamDir)) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "attempt-" + String(input.attempt) + ".json"), JSON.stringify(record, null, 2) + "\n");
    appendFileSync(join(dir, "summary.jsonl"), JSON.stringify(record) + "\n");
  }
  return record;
}

export function recordLoopHealthProof(teamDir: string, proofOk: boolean): void {
  const dir = join(teamDir, "loop-health");
  if (!existsSync(dir)) return;
  const attempts = readdirSync(dir).filter((name) => /^attempt-\d+\.json$/.test(name)).sort();
  const latest = attempts.at(-1);
  if (latest === undefined) return;
  const current = JSON.parse(readFileSync(join(dir, latest), "utf8")) as LoopHealthRecord;
  const updated: LoopHealthRecord = { ...current, proofResult: proofOk ? "pass" : "fail", recordedAt: new Date().toISOString() };
  for (const root of roots(teamDir)) {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, latest), JSON.stringify(updated, null, 2) + "\n");
    appendFileSync(join(root, "summary.jsonl"), JSON.stringify(updated) + "\n");
  }
}

export function loopHealthTeamDir(checkout: string, teamDir?: string): string | undefined {
  if (teamDir !== undefined && teamDir !== "") return teamDir;
  const parent = join(checkout, "..", "..");
  return existsSync(parent) ? parent : undefined;
}

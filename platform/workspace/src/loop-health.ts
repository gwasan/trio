import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { costControlDir, modelUsageCost, readModelUsage, type ModelBudget } from "../../model-provider/src/cost-budget.ts";

export type LoopHealthOutcome = "merged" | "reverted" | "open" | "failed" | "aborted";
export type TrustStage = "low-trust" | "high-trust" | "factory";

export type LoopHealthRecord = {
  readonly trajectoryPath: string;
  readonly attempt: number;
  readonly costUsd: number | null;
  readonly tokens: { readonly input: number; readonly output: number; readonly reasoning: number; readonly cacheRead: number; readonly cacheWrite: number } | null;
  readonly gateResult: "pass" | "fail" | "aborted";
  readonly proofResult: "pass" | "fail" | "not-run";
  readonly humanCatches: readonly string[];
  readonly outcome: LoopHealthOutcome;
  readonly model?: string;
  readonly modelReason?: string;
  readonly recordedAt: string;
};

export type LoopHealthSummary = {
  readonly stage: TrustStage;
  readonly window: number;
  readonly totalAttempts: number;
  readonly totalChanges: number;
  readonly mergedChanges: number;
  readonly revertedChanges: number;
  readonly humanCatches: number;
  readonly mergeRate: number;
  readonly attemptsPerAccepted: number | null;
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

function attemptFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => /^attempt-\d+\.json$/.test(name)).sort((a, b) => fileNumber(a) - fileNumber(b));
}

function fileNumber(name: string): number {
  return Number(name.slice(8, -5));
}

function nextFileNumber(teamDir: string, attempt: number): number {
  const latest = attemptFiles(join(teamDir, "loop-health")).at(-1);
  return latest === undefined ? attempt : Math.max(attempt, fileNumber(latest) + 1);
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

function usageCursorPath(teamDir: string): string {
  return join(teamDir, "loop-health", "usage-cursor.json");
}

function lastUsageRow(teamDir: string, database: string, latestRow: number): number | undefined {
  const file = usageCursorPath(teamDir);
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { database?: unknown; row?: unknown };
    if (parsed.database !== database || typeof parsed.row !== "number" || parsed.row > latestRow) return undefined;
    return parsed.row;
  } catch {
    return undefined;
  }
}

function maxPartRow(database: string): number {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const row = db.prepare("select max(rowid) as row from part").get() as { row?: number | null };
    return typeof row.row === "number" ? row.row : 0;
  } finally {
    db.close();
  }
}

function usageSnapshot(teamDir: string): { costUsd: number | null; tokens: LoopHealthRecord["tokens"] } {
  const unknown = { costUsd: null, tokens: null };
  const modelBudget = budget();
  const database = trajectoryDatabase();
  if (database === undefined) return unknown;
  const priced = modelBudget !== undefined && modelBudget.database === database ? modelBudget : undefined;
  try {
    const latestRow = maxPartRow(database);
    const previousRow = lastUsageRow(teamDir, database, latestRow);
    mkdirSync(join(teamDir, "loop-health"), { recursive: true });
    writeFileSync(usageCursorPath(teamDir), JSON.stringify({ database, row: latestRow }) + "\n");
    if (previousRow === undefined && priced === undefined) return unknown;
    const usage = readModelUsage(database, Math.max(previousRow ?? 0, priced?.baselineRow ?? 0));
    return {
      costUsd: priced === undefined ? null : modelUsageCost(usage, priced),
      tokens: { input: usage.input, output: usage.output, reasoning: usage.reasoning, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite },
    };
  } catch {
    return unknown;
  }
}

export function recordLoopHealthAttempt(input: {
  readonly teamDir: string;
  readonly attempt: number;
  readonly gateOk: boolean;
  readonly aborted?: boolean;
  readonly output: string;
  readonly model?: string;
  readonly modelReason?: string;
  readonly humanCatches?: readonly string[];
  readonly outcome?: LoopHealthOutcome;
}): LoopHealthRecord {
  if (!knownDataDirectory(input.teamDir)) {
    noticeLoopHealthSkip("the team directory is outside a known data directory.");
    return {
      trajectoryPath: "",
      attempt: input.attempt,
      costUsd: null,
      tokens: null,
      gateResult: input.aborted === true ? "aborted" : input.gateOk ? "pass" : "fail",
      proofResult: "not-run",
      humanCatches: input.humanCatches ?? [],
      outcome: input.outcome ?? (input.aborted === true ? "aborted" : input.gateOk ? "open" : "failed"),
      recordedAt: new Date().toISOString(),
    };
  }
  const number = nextFileNumber(input.teamDir, input.attempt);
  const usage = usageSnapshot(input.teamDir);
  const model = input.model ?? (process.env.TRIO_MODEL ?? "").trim();
  const modelReason = input.modelReason ?? (process.env.TRIO_MODEL_REASON ?? "").trim();
  const gateResult: LoopHealthRecord["gateResult"] = input.aborted === true ? "aborted" : input.gateOk ? "pass" : "fail";
  const outcome: LoopHealthOutcome = input.outcome ?? (input.aborted === true ? "aborted" : input.gateOk ? "open" : "failed");
  const record: LoopHealthRecord = {
    trajectoryPath: saveTrajectory(input.teamDir, number, input.output),
    attempt: input.attempt,
    costUsd: usage.costUsd,
    tokens: usage.tokens,
    gateResult,
    proofResult: "not-run",
    humanCatches: input.humanCatches ?? [],
    outcome,
    ...(model === "" ? {} : { model }),
    ...(modelReason === "" ? {} : { modelReason }),
    recordedAt: new Date().toISOString(),
  };
  for (const dir of roots(input.teamDir)) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "attempt-" + String(number) + ".json"), JSON.stringify(record, null, 2) + "\n");
    appendFileSync(join(dir, "summary.jsonl"), JSON.stringify(record) + "\n");
  }
  return record;
}

export function recordLoopHealthProof(teamDir: string, proofOk: boolean): void {
  if (!knownDataDirectory(teamDir)) {
    noticeLoopHealthSkip("the team directory is outside a known data directory.");
    return;
  }
  const dir = join(teamDir, "loop-health");
  if (!existsSync(dir)) return;
  const latest = attemptFiles(dir).at(-1);
  if (latest === undefined) return;
  const current = JSON.parse(readFileSync(join(dir, latest), "utf8")) as LoopHealthRecord;
  const updated: LoopHealthRecord = {
    ...current,
    proofResult: proofOk ? "pass" : "fail",
    outcome: proofOk ? current.outcome : "failed",
    recordedAt: new Date().toISOString(),
  };
  for (const root of roots(teamDir)) {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, latest), JSON.stringify(updated, null, 2) + "\n");
    appendFileSync(join(root, "summary.jsonl"), JSON.stringify(updated) + "\n");
  }
}

export function recordLoopHealthOutcome(teamDir: string, outcome: "merged" | "reverted", humanCatches?: readonly string[]): void {
  if (!knownDataDirectory(teamDir)) {
    noticeLoopHealthSkip("the team directory is outside a known data directory.");
    return;
  }
  const dir = join(teamDir, "loop-health");
  if (!existsSync(dir)) return;
  const latest = attemptFiles(dir).at(-1);
  if (latest === undefined) return;
  const current = JSON.parse(readFileSync(join(dir, latest), "utf8")) as LoopHealthRecord;
  const updated: LoopHealthRecord = {
    ...current,
    outcome,
    ...(humanCatches === undefined ? {} : { humanCatches }),
    recordedAt: new Date().toISOString(),
  };
  for (const root of roots(teamDir)) {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, latest), JSON.stringify(updated, null, 2) + "\n");
    appendFileSync(join(root, "summary.jsonl"), JSON.stringify(updated) + "\n");
  }
}

export function readLoopHealthRecords(teamDir: string): LoopHealthRecord[] {
  const dir = join(teamDir, "loop-health");
  const records: LoopHealthRecord[] = [];
  for (const name of attemptFiles(dir)) {
    try {
      records.push(JSON.parse(readFileSync(join(dir, name), "utf8")) as LoopHealthRecord);
    } catch {
      continue;
    }
  }
  return records;
}

function recordDirectories(root: string): string[] {
  const found = [root, join(root, "data"), join(root, ".trio-data")];
  for (const teams of [join(root, "data", "teams"), join(root, ".trio-data", "teams"), join(root, "teams")]) {
    if (!existsSync(teams)) continue;
    for (const name of readdirSync(teams).sort()) found.push(join(teams, name));
  }
  return found.filter((dir) => existsSync(join(dir, "loop-health")));
}

function changesFrom(records: readonly LoopHealthRecord[]): LoopHealthOutcome[] {
  const changes: LoopHealthOutcome[] = [];
  let previous: LoopHealthRecord | undefined;
  for (const record of records) {
    const continues = previous !== undefined && record.attempt > previous.attempt && previous.outcome !== "merged" && previous.outcome !== "reverted";
    if (continues) changes.pop();
    changes.push(record.outcome);
    previous = record;
  }
  return changes;
}

function summarizeRecords(records: readonly LoopHealthRecord[], window: number): LoopHealthSummary {
  const changes = changesFrom(records);
  const totalAttempts = records.length;
  const mergedChanges = changes.filter((outcome) => outcome === "merged").length;
  const revertedChanges = changes.filter((outcome) => outcome === "reverted").length;
  const totalChanges = changes.filter((outcome) => outcome !== "open").length;
  const humanCatches = records.reduce((sum, r) => sum + (Array.isArray(r.humanCatches) ? r.humanCatches.length : 0), 0);
  const mergeRate = totalChanges === 0 ? 0 : mergedChanges / totalChanges;
  const attemptsPerAccepted = mergedChanges === 0 ? null : totalAttempts / mergedChanges;
  let stage: TrustStage = "low-trust";
  if (attemptsPerAccepted !== null && humanCatches === 0 && revertedChanges === 0) {
    if (mergeRate >= 0.9 && attemptsPerAccepted <= 1.2) stage = "factory";
    else if (mergeRate >= 0.8 && attemptsPerAccepted <= 1.5) stage = "high-trust";
  }
  return { stage, window, totalAttempts, totalChanges, mergedChanges, revertedChanges, humanCatches, mergeRate, attemptsPerAccepted };
}

export function summarizeLoopHealth(root: string, window = 20): LoopHealthSummary {
  const teams = recordDirectories(root).map((dir) => {
    const records = readLoopHealthRecords(dir);
    return summarizeRecords(window > 0 ? records.slice(-window) : records, window);
  });
  const [only] = teams;
  if (only === undefined) return summarizeRecords([], window);
  if (teams.length === 1) return only;
  const sum = (pick: (team: LoopHealthSummary) => number): number => teams.reduce((total, team) => total + pick(team), 0);
  const totalAttempts = sum((team) => team.totalAttempts);
  const totalChanges = sum((team) => team.totalChanges);
  const mergedChanges = sum((team) => team.mergedChanges);
  const stages: readonly TrustStage[] = ["low-trust", "high-trust", "factory"];
  return {
    stage: stages.find((stage) => teams.some((team) => team.stage === stage)) ?? "low-trust",
    window,
    totalAttempts,
    totalChanges,
    mergedChanges,
    revertedChanges: sum((team) => team.revertedChanges),
    humanCatches: sum((team) => team.humanCatches),
    mergeRate: totalChanges === 0 ? 0 : mergedChanges / totalChanges,
    attemptsPerAccepted: mergedChanges === 0 ? null : totalAttempts / mergedChanges,
  };
}

function noticeLoopHealthSkip(reason: string): void {
  console.error("Fix: loop-health recording skipped because " + reason);
}

function explicitTeamDirectory(teamDir?: string): string | undefined {
  const named = (teamDir ?? "").trim();
  if (named !== "") return named;
  const fromEnv = (process.env.TRIO_TEAM_DIR ?? "").trim();
  return fromEnv === "" ? undefined : fromEnv;
}

function knownDataDirectory(dir: string): boolean {
  const resolved = resolve(dir);
  if (resolved === "" || resolved === sep) return false;
  const dataDir = (process.env.TRIO_DATA_DIR ?? "").trim();
  if (dataDir === "") return true;
  const root = resolve(dataDir);
  return resolved === root || resolved.startsWith(root + sep);
}

export function loopHealthTeamDir(_checkout: string, teamDir?: string): string | undefined {
  const explicit = explicitTeamDirectory(teamDir);
  if (explicit === undefined) {
    noticeLoopHealthSkip("no team directory is set.");
    return undefined;
  }
  if (!knownDataDirectory(explicit)) {
    noticeLoopHealthSkip("the team directory is outside a known data directory.");
    return undefined;
  }
  return explicit;
}

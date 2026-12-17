import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parse } from "yaml";

import type { Feature, FeatureMove } from "./features.ts";
import { inWindow } from "./features.ts";

export type Transition = {
  readonly from: string;
  readonly to: string;
  readonly when: string;
};

export type TransitionTable = {
  readonly states: readonly string[];
  readonly edges: readonly Transition[];
};

const subject =
  /^(\d{4}-\d{2}-\d{2})T\S+\tmove ([A-Za-z0-9][A-Za-z0-9._-]*): ([A-Za-z0-9][A-Za-z0-9._-]*) -> ([A-Za-z0-9][A-Za-z0-9._-]*)$/;

export function readTransitions(file: string): TransitionTable {
  const parsed = parse(readFileSync(file, "utf8")) as unknown;
  if (typeof parsed !== "object" || parsed === null) throw new Error("Fix: transitions.yaml is not an object.");
  const record = parsed as Record<string, unknown>;
  if (!Array.isArray(record.states) || !Array.isArray(record.transitions)) {
    throw new Error("Fix: transitions.yaml is missing states or transitions.");
  }
  const states = record.states.filter((state): state is string => typeof state === "string");
  const edges: Transition[] = [];
  for (const item of record.transitions) {
    if (typeof item !== "object" || item === null) continue;
    const edge = item as Record<string, unknown>;
    if (typeof edge.from !== "string" || typeof edge.to !== "string" || typeof edge.when !== "string") continue;
    edges.push({ from: edge.from, to: edge.to, when: edge.when });
  }
  return { states, edges };
}

export function legalEdge(table: TransitionTable, from: string, to: string): boolean {
  return table.edges.some((edge) => edge.from === from && edge.to === to);
}

export function edgeLabel(table: TransitionTable, from: string, to: string): string {
  const when = table.edges.find((edge) => edge.from === from && edge.to === to)?.when ?? "always";
  const cleaned = when.replaceAll(/[^A-Za-z0-9 -]/g, "").trim();
  return cleaned === "" ? "always" : cleaned;
}

/**
 * SQLite state_changes win when the file exists and has rows.
 * Otherwise front matter moves are used, plus git subjects when this is not a fixture.
 */
export function preferStoredMoves(sqlite: readonly FeatureMove[], files: readonly FeatureMove[]): readonly FeatureMove[] {
  return sqlite.length > 0 ? sqlite : files;
}

export async function windowMoves(
  features: readonly Feature[],
  appRoot: string,
  team: string,
  now: Date,
  days: number,
  fixtures: boolean,
): Promise<readonly FeatureMove[]> {
  const database = join(appRoot, "data/work-items.sqlite");
  const stored = fixtures ? [] : await readSqliteMoves(database, team);
  const files = features.flatMap((feature) => feature.moves);
  const recorded = preferStoredMoves(stored, files);
  const logged = fixtures || stored.length > 0 ? [] : gitMoves(appRoot, team);
  return dedupe(recorded.concat(logged).filter((move) => move.team === team && inWindow(move.at, now, days)));
}

export function latestTo(moves: readonly FeatureMove[], id: string): string | undefined {
  const mine = moves.filter((move) => move.id === id).sort((left, right) => left.at.localeCompare(right.at));
  return mine.at(-1)?.to;
}

function dedupe(moves: readonly FeatureMove[]): FeatureMove[] {
  const seen = new Set<string>();
  const unique: FeatureMove[] = [];
  for (const move of moves) {
    const key = `${move.id}\t${move.from}\t${move.to}\t${move.at}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(move);
  }
  return unique;
}

export function parseGitMoves(text: string, team: string): FeatureMove[] {
  const moves: FeatureMove[] = [];
  for (const line of text.split("\n")) {
    const match = subject.exec(line);
    if (match === null) continue;
    const at = match[1];
    const id = match[2];
    const from = match[3];
    const to = match[4];
    if (at === undefined || id === undefined || from === undefined || to === undefined) continue;
    if (!id.startsWith(`${team}-`)) continue;
    moves.push({ id, team, from, to, at });
  }
  return moves;
}

function gitMoves(appRoot: string, team: string): FeatureMove[] {
  if (!existsSync(join(appRoot, ".git"))) return [];
  try {
    const text = execFileSync("git", ["-C", appRoot, "log", "--format=%cI%x09%s"], { encoding: "utf8" });
    return parseGitMoves(text, team);
  } catch {
    return [];
  }
}

export async function readSqliteMoves(file: string, team: string): Promise<readonly FeatureMove[]> {
  if (!existsSync(file)) return [];
  try {
    const sqlite = await import("node:sqlite");
    const database = new sqlite.DatabaseSync(file, { readOnly: true });
    try {
      const rows = database.prepare("select item_id, team, from_state, to_state, at from state_changes where team = ?").all(team);
      const moves: FeatureMove[] = [];
      for (const row of rows) {
        if (typeof row.item_id !== "string" || typeof row.team !== "string") continue;
        if (typeof row.from_state !== "string" || typeof row.to_state !== "string" || typeof row.at !== "string") continue;
        moves.push({
          id: row.item_id,
          team: row.team,
          from: row.from_state,
          to: row.to_state,
          at: row.at.slice(0, 10),
        });
      }
      return moves;
    } finally {
      database.close();
    }
  } catch {
    return [];
  }
}

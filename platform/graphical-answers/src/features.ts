import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parse } from "yaml";

import type { SizeRule } from "./catalog.ts";
import { isSafeId, plain } from "./text.ts";

export type FeatureMove = {
  readonly id: string;
  readonly team: string;
  readonly from: string;
  readonly to: string;
  readonly at: string;
};

export type Feature = {
  readonly id: string;
  readonly team: string;
  readonly state: string;
  readonly size: "big" | "small";
  readonly checks: number;
  readonly summary: string;
  readonly moves: readonly FeatureMove[];
};

const date = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Size comes from the catalog rule, not from the model.
 * A front-matter `size` of big or small wins. Otherwise a feature is big
 * when its acceptance-check count is at least the catalog threshold.
 */
export function featureSize(explicit: unknown, checks: number, rule: SizeRule): "big" | "small" | undefined {
  if (explicit === rule.big) return "big";
  if (explicit === rule.small) return "small";
  if (explicit !== undefined) return undefined;
  return checks >= rule.threshold ? "big" : "small";
}

export function readFeatures(specsRoot: string, team: string, rule: SizeRule): readonly Feature[] {
  const directory = join(specsRoot, team);
  let names: string[] = [];
  try {
    names = readdirSync(directory).filter((name) => name.endsWith(".md")).sort();
  } catch {
    return [];
  }
  const features: Feature[] = [];
  for (const name of names) {
    const feature = readFeature(join(directory, name), team, rule);
    if (feature !== undefined) features.push(feature);
  }
  return features;
}

function readFeature(file: string, team: string, rule: SizeRule): Feature | undefined {
  const text = readFileSync(file, "utf8");
  const matter = frontMatter(text);
  if (matter === undefined) return undefined;
  if (matter.team !== team || typeof matter.identifier !== "string" || !isSafeId(matter.identifier) || typeof matter.state !== "string") return undefined;
  const checks = Array.isArray(matter.checks) ? matter.checks.length : undefined;
  if (checks === undefined) return undefined;
  const size = featureSize(matter.size, checks, rule);
  if (size === undefined) return undefined;
  const heading = text.split("\n").find((line) => line.startsWith("# "));
  return {
    id: matter.identifier,
    team,
    state: matter.state,
    size,
    checks,
    summary: plain(heading === undefined ? matter.identifier : heading.slice(2), matter.identifier),
    moves: movesOf(matter.identifier, team, matter.moves),
  };
}

function frontMatter(text: string): Record<string, unknown> | undefined {
  if (!text.startsWith("---\n")) return undefined;
  const end = text.indexOf("\n---\n", 4);
  if (end < 0) return undefined;
  const parsed = parse(text.slice(4, end)) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  return parsed as Record<string, unknown>;
}

function movesOf(id: string, team: string, value: unknown): FeatureMove[] {
  if (!Array.isArray(value)) return [];
  const moves: FeatureMove[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) continue;
    const move = item as Record<string, unknown>;
    if (typeof move.at !== "string" || !date.test(move.at) || typeof move.from !== "string" || typeof move.to !== "string") continue;
    moves.push({ id, team, from: move.from, to: move.to, at: move.at });
  }
  return moves;
}

export function inWindow(at: string, now: Date, days: number): boolean {
  if (!date.test(at)) return false;
  const stamp = Date.parse(`${at}T00:00:00Z`);
  if (Number.isNaN(stamp)) return false;
  const start = now.getTime() - days * 24 * 60 * 60 * 1000;
  return stamp >= start && stamp <= now.getTime();
}

import { readFileSync } from "node:fs";

import { parse } from "yaml";

export type GraphicalConfig = {
  readonly enabled: boolean;
  readonly tokenEnv: string;
  readonly repository: string;
};

const fallback: GraphicalConfig = {
  enabled: false,
  tokenEnv: "GITHUB_TOKEN",
  repository: "gwasan/trio",
};

const tokenName = /^[A-Z][A-Z0-9_]{0,63}$/;
const tokenRef = /^env:[A-Z][A-Z0-9_]{0,63}$/;
const repository = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function readGraphicalConfig(file: string): GraphicalConfig {
  let parsed: unknown;
  try {
    parsed = parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
  if (typeof parsed !== "object" || parsed === null || !("ui" in parsed)) return fallback;
  const ui = (parsed as { ui?: unknown }).ui;
  if (typeof ui !== "object" || ui === null) return fallback;
  const record = ui as Record<string, unknown>;
  const token = record.github_token;
  const repo = record.github_repository;
  if (typeof token !== "string" || !tokenRef.test(token) || typeof repo !== "string" || !repository.test(repo)) return fallback;
  const name = token.slice("env:".length);
  if (!tokenName.test(name)) return fallback;
  return {
    enabled: record.graphical_answers === true,
    tokenEnv: name,
    repository: repo,
  };
}

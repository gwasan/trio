import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parse } from "yaml";

import { configuredTeams } from "./teams.ts";

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function load(root: string, path: string): Record<string, unknown> {
  const file = join(root, path);
  if (!existsSync(file)) return {};
  const value: unknown = parse(readFileSync(file, "utf8"));
  return record(value) ? value : {};
}

export function sharedMonorepoProblems(root: string): string[] {
  try {
    const problems: string[] = [];
    const app = load(root, "trio.config.yaml");
    const base = load(root, "config/base.yaml");
    const settings = [app.sharedMonorepo, base.sharedMonorepo].filter(
      (value) => value !== undefined && value !== false,
    );
    for (const value of [app.sharedMonorepo, base.sharedMonorepo]) {
      if (value !== undefined && typeof value !== "boolean" && !(typeof value === "string" && REPOSITORY.test(value))) {
        return ["Fix: sharedMonorepo must be false, true, or one repository written as owner/repo."];
      }
    }
    if (settings.length === 0) return problems;

    const explicit = [...new Set(settings.filter((value): value is string => typeof value === "string").map((value) => value.toLowerCase()))];
    if (explicit.length > 1) return ["Fix: config/base.yaml and trio.config.yaml name different shared monorepos."];
    let shared: string | undefined = explicit[0];

    const accept = (repo: unknown, where: string): void => {
      if (typeof repo !== "string" || !REPOSITORY.test(repo)) {
        problems.push("Fix: " + where + " must name a repository as owner/repo.");
        return;
      }
      const normalized = repo.toLowerCase();
      if (shared === undefined) shared = normalized;
      if (normalized !== shared) {
        problems.push("Fix: " + where + " targets " + repo + ". sharedMonorepo requires every team to target only " + shared + ".");
      }
    };

    for (const team of configuredTeams(root)) {
      const path = "config/teams/" + team + "/team.yaml";
      const targets = load(root, path).targetRepos;
      if (!Array.isArray(targets) || targets.length !== 1) {
        problems.push("Fix: " + path + " must list exactly one targetRepos entry because sharedMonorepo is enabled.");
        continue;
      }
      const target: unknown = targets[0];
      accept(record(target) ? target.repo : undefined, path);
    }
    for (const key of ["products", "repos"]) {
      const entries = app[key];
      if (entries === undefined) continue;
      if (!Array.isArray(entries)) {
        problems.push("Fix: trio.config.yaml " + key + " must list the shared monorepo.");
        continue;
      }
      for (const entry of entries) {
        accept(record(entry) ? entry.repo : undefined, "trio.config.yaml " + key);
      }
    }
    return problems;
  } catch (error) {
    return ["Fix: could not check sharedMonorepo: " + (error instanceof Error ? error.message : String(error))];
  }
}

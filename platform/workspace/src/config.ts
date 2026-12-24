import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parse } from "yaml";

import { targetRepoSchema, type TargetRepo } from "./schema.ts";

export function loadTargetRepos(root: string, team: string): TargetRepo[] {
  const candidates = [
    join(root, "config/teams", team, "team.yaml"),
    join(root, "template/fixtures/demo/config/teams", team, "team.yaml"),
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    const document = parse(readFileSync(file, "utf8")) as { targetRepos?: unknown };
    if (!Array.isArray(document.targetRepos)) continue;
    const repos: TargetRepo[] = [];
    for (const entry of document.targetRepos) {
      const parsed = targetRepoSchema.safeParse(entry);
      if (parsed.success) repos.push(parsed.data);
    }
    if (repos.length > 0) return repos;
  }
  return [{ name: team, repo: `local/${team}`, defaultBranch: "main" }];
}

/** Where GitHub delivery keeps its checkout of a team's target repository. */
export function checkoutPath(teamDir: string, repo: TargetRepo): string {
  return join(teamDir, "checkout", repo.repo.replace("/", "__"));
}

export function resolveTargetRoot(
  team: string,
  repos: readonly TargetRepo[],
  root?: string,
  teamDir?: string,
): string | undefined {
  const fromEnv = process.env.TRIO_TARGET_ROOT;
  if (fromEnv !== undefined && fromEnv !== "" && existsSync(fromEnv)) return fromEnv;
  const named = repos[0]?.name;
  if (named !== undefined && fromEnv !== undefined) {
    const nested = join(fromEnv, named);
    if (existsSync(nested)) return nested;
  }
  if (root !== undefined) {
    const local = join(root, "apps", team);
    if (existsSync(local)) return local;
  }
  if (teamDir !== undefined && repos[0] !== undefined) {
    const checkout = checkoutPath(teamDir, repos[0]);
    if (existsSync(checkout)) return checkout;
  }
  return undefined;
}

export function resolveDataDir(explicit: string | undefined, root: string): string {
  if (explicit !== undefined && explicit !== "") return explicit;
  if (process.env.TRIO_DATA_DIR !== undefined && process.env.TRIO_DATA_DIR !== "") return process.env.TRIO_DATA_DIR;
  return join(root, ".trio-data");
}

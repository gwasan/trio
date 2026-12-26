import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { TEAM_NAME } from "../../../platform/gate/src/teams.ts";
import { openWorkspaceMemory } from "../../../platform/team-store/src/workspace-memory.ts";
import { ensureCharterPlaceholders } from "../../../platform/workspace/src/charter.ts";
import { addTeam } from "./add-team.ts";
import { createApp, type CreateAppIdentity } from "./new-app.ts";
import { parseTargetRepoList, type TargetRepo } from "./target-repo.ts";

export type InitRequest = {
  readonly dir: string | undefined;
  readonly identity: CreateAppIdentity;
  readonly teams: readonly string[];
  readonly targetRepos: readonly TargetRepo[] | undefined;
  readonly tgzDir: string | undefined;
};

function flagValue(args: readonly string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`Fix: ${flag} needs a value.`);
  return value;
}

function splitList(value: string): string[] {
  return value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

export function parseInitRequest(args: readonly string[]): InitRequest {
  let dir: string | undefined;
  let repo: string | undefined;
  let owner: string | undefined;
  let app: string | undefined;
  let region: string | undefined;
  let models: string[] | undefined;
  let tgzDir: string | undefined;
  const teams: string[] = [];
  const targetRepoSpecs: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (
      token === "--repo" ||
      token === "--git-url" ||
      token === "--owner" ||
      token === "--app" ||
      token === "--region" ||
      token === "--models" ||
      token === "--teams" ||
      token === "--target-repo" ||
      token === "--tgz-dir" ||
      token === "--dir"
    ) {
      const value = flagValue(args, index, token);
      if (token === "--repo" || token === "--git-url") {
        if (repo !== undefined) throw new Error("Fix: --git-url was given more than once.");
        repo = value;
      } else if (token === "--owner") {
        if (owner !== undefined) throw new Error("Fix: --owner was given more than once.");
        owner = value;
      } else if (token === "--app") {
        if (app !== undefined) throw new Error("Fix: --app was given more than once.");
        app = value;
      } else if (token === "--region") {
        if (region !== undefined) throw new Error("Fix: --region was given more than once.");
        region = value;
      } else if (token === "--models") {
        if (models !== undefined) throw new Error("Fix: --models was given more than once.");
        models = splitList(value);
      } else if (token === "--teams") {
        teams.push(...splitList(value));
      } else if (token === "--target-repo") {
        targetRepoSpecs.push(value);
      } else if (token === "--tgz-dir") {
        if (tgzDir !== undefined) throw new Error("Fix: --tgz-dir was given more than once.");
        tgzDir = value;
      } else {
        if (dir !== undefined) throw new Error("Fix: trio init takes one directory.");
        dir = value;
      }
      index += 1;
      continue;
    }
    if (token !== undefined && token.startsWith("--")) {
      throw new Error(
        `Fix: ${token} is not a trio init option. Pass the directory, --teams, --target-repo, --tgz-dir, --region, --models, --git-url, --app, --repo, and --owner.`,
      );
    }
    if (dir !== undefined) throw new Error("Fix: trio init takes one directory.");
    dir = token;
  }
  const uniqueTeams: string[] = [];
  for (const team of teams) {
    if (!TEAM_NAME.test(team)) {
      throw new Error("Fix: --teams names must match [a-z][a-z0-9-]{0,31}.");
    }
    if (uniqueTeams.includes(team)) throw new Error(`Fix: --teams lists ${team} twice.`);
    uniqueTeams.push(team);
  }
  if (targetRepoSpecs.length > 0 && uniqueTeams.length === 0) {
    throw new Error("Fix: --target-repo needs --teams.");
  }
  return {
    dir: dir === undefined ? undefined : resolve(dir),
    identity: {
      ...(repo !== undefined ? { repo } : {}),
      ...(owner !== undefined ? { owner } : {}),
      ...(app !== undefined ? { app } : {}),
      ...(region !== undefined ? { region } : {}),
      ...(models !== undefined ? { models } : {}),
    },
    teams: uniqueTeams,
    targetRepos: targetRepoSpecs.length === 0 ? undefined : parseTargetRepoList(targetRepoSpecs),
    tgzDir,
  };
}

function writeReadmeTeam(dir: string, team: string): void {
  const file = join(dir, "README.md");
  if (!existsSync(file) || team === "payments") return;
  writeFileSync(file, readFileSync(file, "utf8").replaceAll("payments", team));
}

export function initWorkspace(args: readonly string[], env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): number {
  let request: InitRequest;
  try {
    request = parseInitRequest(args);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "trio failed");
    return 1;
  }
  const created = createApp(request.dir, env, cwd, request.identity, request.tgzDir);
  if (created !== 0) return created;
  const root = request.dir;
  if (root === undefined) return 1;
  if (request.targetRepos !== undefined) {
    const apps = join(root, "apps");
    if (existsSync(apps)) rmSync(apps, { recursive: true, force: true });
  }
  for (const team of request.teams) {
    const added = addTeam(team, root, "plain", request.targetRepos === undefined ? {} : { targetRepos: request.targetRepos });
    if (added !== 0) return added;
  }
  const firstTeam = request.teams[0];
  if (firstTeam !== undefined) writeReadmeTeam(root, firstTeam);
  if (firstTeam !== undefined) {
    const memory = openWorkspaceMemory({ dataDir: join(root, ".trio-data") });
    try {
      ensureCharterPlaceholders(memory, firstTeam);
    } finally {
      memory.close();
    }
  }
  return 0;
}

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { addTeam, type AreaStacks } from "./add-team.ts";

export function appReadmeCommands(readme: string): string[] {
  const fence = /```sh\n([\s\S]*?)```/.exec(readme)?.[1];
  if (fence === undefined) return [];
  return fence
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  const value = index === -1 ? undefined : args[index + 1];
  if (value === undefined || value.startsWith("--")) return undefined;
  return value;
}

/** Run the README's add-team arguments. The team name in the line is replaced. */
export function documentedAddCreatesTeam(readme: string, appDir: string, team: string): boolean {
  const line = appReadmeCommands(readme).find((command) => command.startsWith("pnpm exec trio add team "));
  if (line === undefined) return false;
  const args = line.slice("pnpm exec trio ".length).split(/\s+/);
  const nameAt = args.indexOf("team");
  const current = args[nameAt + 1];
  if (nameAt === -1 || current === undefined || current.startsWith("--")) return false;
  args[nameAt + 1] = team;
  const web = flagValue(args, "--web-stack");
  const api = flagValue(args, "--api-stack");
  const single = flagValue(args, "--stack");
  let stack: string | AreaStacks = "plain";
  if (web !== undefined || api !== undefined) {
    stack = { ...(web !== undefined ? { web } : {}), ...(api !== undefined ? { api } : {}) };
  } else if (single !== undefined) {
    stack = single;
  }
  return addTeam(team, appDir, stack) === 0 && existsSync(join(appDir, "apps", team)) && existsSync(join(appDir, "config/teams", team));
}

/** The command the old README printed. It is not installed on PATH. */
export function bareTrioAddSucceeds(team: string, appDir: string, env: NodeJS.ProcessEnv): boolean {
  const result = spawnSync("trio", ["add", "team", team, "--web-stack", "nextjs", "--api-stack", "nestjs"], {
    cwd: appDir,
    env,
    encoding: "utf8",
  });
  return result.status === 0 && existsSync(join(appDir, "config/teams", team));
}

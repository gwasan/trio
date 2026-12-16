import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** Approved team names, in portal order. payments is first. */
export const REQUIRED_TEAMS = ["payments", "orders", "catalog", "accounts", "support"] as const;

export type TeamName = (typeof REQUIRED_TEAMS)[number];

export const TEAM_AREAS = ["apis", "screens", "specs", "config/teams"] as const;

export const PLATFORM_PREFIXES = [
  "platform/",
  "deploy/",
  "config/schema/",
  "specs/platform/",
  ".github/",
] as const;

export const PLATFORM_FILES = [
  "config/base.yaml",
  "config/transitions.yaml",
  "CODEOWNERS",
  "Makefile",
  "package.json",
  "pnpm-workspace.yaml",
  "pnpm-lock.yaml",
  "tsconfig.json",
  "playwright.config.ts",
  "README.md",
  ".gitignore",
  ".npmrc",
  ".dockerignore",
  "trio.config.yaml",
] as const;

/** Names that sit next to team folders and are not teams. specs/platform is one. */
const RESERVED_DIRS = new Set(["platform"]);

export function discoverTeamDirs(root: string): string[] {
  const found = new Set<string>();
  for (const area of TEAM_AREAS) {
    const dir = join(root, area);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (name.startsWith(".") || RESERVED_DIRS.has(name)) continue;
      if (statSync(join(dir, name)).isDirectory()) found.add(name);
    }
  }
  return [...found].sort();
}

export function unexpectedTeamRootProblems(root: string): string[] {
  const problems: string[] = [];
  for (const area of TEAM_AREAS) {
    const dir = join(root, area);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      const allowedPlatform = area === "specs" && name === "platform";
      const hidden = name.startsWith(".");
      const platformNamed = name === "platform" && !allowedPlatform;
      if (!hidden && !platformNamed) continue;
      if (!statSync(join(dir, name)).isDirectory()) continue;
      problems.push(
        `Fix: remove ${area}/${name}. The scope check rejects a folder named platform or a folder whose name starts with a dot under a team root. specs/platform is the only exception.`,
      );
    }
  }
  return problems;
}

export function assertApprovedTeams(found: readonly string[]): string[] {
  const problems: string[] = [];
  const expected = [...REQUIRED_TEAMS];
  const missing = expected.filter((team) => !found.includes(team));
  const extra = found.filter((team) => !(expected as readonly string[]).includes(team));
  if (missing.length > 0) {
    problems.push(
      `Fix: these approved teams have no config/teams overlay: ${missing.join(", ")}. Copy config/teams/orders and set team.`,
    );
  }
  if (extra.length > 0) {
    problems.push(
      `Fix: ${extra.join(", ")} is not an approved team. Add it to REQUIRED_TEAMS in platform/gate/src/teams.ts only when the owner adds a team, then copy apis, screens, specs, and config/teams.`,
    );
  }
  return problems;
}

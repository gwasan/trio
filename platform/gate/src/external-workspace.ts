import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { parse } from "yaml";

import { approvedTeams } from "./teams.ts";

export function workspaceRepository(root: string): string | undefined {
  const file = join(root, "trio.config.yaml");
  if (!existsSync(file)) return undefined;
  const document = parse(readFileSync(file, "utf8")) as { git?: { url?: unknown } } | null;
  const url = document?.git?.url;
  if (typeof url !== "string" || !url.startsWith("https://") || url.includes("@")) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  const parts = parsed.pathname.replace(/\.git$/, "").split("/").filter((part) => part !== "");
  if (parts.length < 2) return undefined;
  const name = `${parts[0]}/${parts[1]}`;
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name) ? name : undefined;
}

function localTeamAppFolders(root: string): boolean {
  const apps = join(root, "apps");
  if (!existsSync(apps) || !statSync(apps).isDirectory()) return false;
  for (const name of readdirSync(apps)) {
    if (name.startsWith(".") || name === "node_modules" || name === "platform") continue;
    const teamDir = join(apps, name);
    if (!statSync(teamDir).isDirectory()) continue;
    if (existsSync(join(teamDir, "api")) || existsSync(join(teamDir, "web"))) return true;
  }
  return false;
}

function teamHasExternalTarget(root: string, team: string, workspace: string | undefined): boolean {
  const file = join(root, "config/teams", team, "team.yaml");
  if (!existsSync(file)) return false;
  const document = parse(readFileSync(file, "utf8")) as { targetRepos?: unknown };
  if (!Array.isArray(document.targetRepos) || document.targetRepos.length === 0) return false;
  for (const entry of document.targetRepos) {
    if (typeof entry !== "object" || entry === null || !("repo" in entry) || typeof entry.repo !== "string") continue;
    if (workspace !== undefined && entry.repo === workspace) continue;
    return true;
  }
  return false;
}

export function externalRepoOnlyWorkspace(root: string): boolean {
  if (localTeamAppFolders(root)) return false;
  const teams = approvedTeams(root);
  if (teams.length === 0) return false;
  const workspace = workspaceRepository(root);
  return teams.every((team) => teamHasExternalTarget(root, team, workspace));
}

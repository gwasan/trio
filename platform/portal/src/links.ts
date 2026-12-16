import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parse } from "yaml";

import { approvedTeams } from "../../gate/src/teams.ts";

export type PortalLink = {
  readonly team: string;
  readonly path: string;
  readonly passwordSecret: string;
};

export function portalLinks(root: string): readonly PortalLink[] {
  const file = join(root, "config/portal.yaml");
  if (!existsSync(file)) return [];
  const document = parse(readFileSync(file, "utf8")) as unknown;
  if (typeof document !== "object" || document === null || !("links" in document) || !Array.isArray(document.links)) {
    return [];
  }
  const links: PortalLink[] = [];
  for (const entry of document.links) {
    if (typeof entry !== "object" || entry === null) continue;
    if (!("team" in entry) || typeof entry.team !== "string") continue;
    if (!("path" in entry) || typeof entry.path !== "string") continue;
    if (!("password_secret" in entry) || typeof entry.password_secret !== "string") continue;
    links.push({ team: entry.team, path: entry.path, passwordSecret: entry.password_secret });
  }
  return links;
}

export function portalTeamNames(root: string): readonly string[] {
  return portalLinks(root).map((link) => link.team);
}

export function portalLinkProblems(root: string): readonly string[] {
  const teams = approvedTeams(root);
  const links = portalLinks(root);
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const link of links) {
    if (seen.has(link.team)) {
      problems.push(`Fix: ${link.team} is listed more than once in config/portal.yaml.`);
    }
    seen.add(link.team);
    if (!teams.includes(link.team)) {
      problems.push(`Fix: config/portal.yaml lists ${link.team}, which has no config/teams/${link.team}/team.yaml.`);
    }
    if (link.path !== `/team/${link.team}`) {
      problems.push(`Fix: set the config/portal.yaml path for ${link.team} to /team/${link.team}.`);
    }
    const expected = `secret://team-${link.team}-password`;
    if (link.passwordSecret !== expected) {
      problems.push(
        `Fix: set the ${link.team} password_secret to ${expected}. The password stays in AWS Secrets Manager, not in git.`,
      );
    }
  }
  for (const team of teams) {
    if (!seen.has(team)) {
      problems.push(`Fix: add a config/portal.yaml link for ${team}. The password is secret://team-${team}-password.`);
    }
  }
  return problems;
}

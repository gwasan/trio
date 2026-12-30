import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parse } from "yaml";

import { loadProductWorkspace, productsForTeam, targetReposFromProducts } from "./product-config.ts";
import type { PathOwnershipConfig, SharedPathRule, TeamPathOwner } from "./path-ownership.ts";
import { targetRepoMatchesSchema } from "./team-schema-validate.ts";
import type { TargetRepo } from "./schema.ts";

function envList(name: string): string[] {
  return (process.env[name] ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

function teamDirs(root: string): string[] {
  const names: string[] = [];
  for (const dir of [join(root, "config/teams"), join(root, "template/fixtures/demo/config/teams")]) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (/^[a-z][a-z0-9-]{0,31}$/.test(name) && existsSync(join(dir, name, "team.yaml"))) names.push(name);
    }
  }
  return names;
}

export function loadConfiguredTeams(root: string): string[] {
  const fromEnv = [...new Set([...envList("TRIO_TEAMS"), ...envList("TRIO_EXTERNAL_TEAMS")])];
  if (fromEnv.length > 0) return fromEnv;
  const names = new Set<string>(teamDirs(root));
  const configFile = join(root, "trio.config.yaml");
  if (existsSync(configFile)) {
    const document = parse(readFileSync(configFile, "utf8")) as { teams?: unknown };
    if (Array.isArray(document.teams)) {
      for (const team of document.teams) {
        if (typeof team === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(team)) names.add(team);
      }
    }
  }
  return [...names];
}

function parseTeamRepos(document: { targetRepos?: unknown }): TargetRepo[] {
  if (!Array.isArray(document.targetRepos)) return [];
  const repos: TargetRepo[] = [];
  for (const entry of document.targetRepos) {
    if (targetRepoMatchesSchema(entry)) repos.push(entry);
  }
  return repos;
}

function enrichRepos(repos: readonly TargetRepo[], root: string, team: string): TargetRepo[] {
  const workspace = loadProductWorkspace(root);
  const products = productsForTeam(workspace, team);
  if (products.length === 0) return [...repos];
  const byName = new Map(products.map((product) => [product.name, product]));
  const configured = new Set(products.map((product) => product.repo));
  if (repos.length === 0 || repos.some((repo) => !configured.has(repo.repo))) return targetReposFromProducts(products);
  return repos.map((repo) => {
    const product = byName.get(repo.name);
    if (product === undefined) return repo;
    return {
      ...repo,
      role: repo.role ?? product.role,
      stack: repo.stack ?? product.stack,
      ...(repo.path === undefined && product.path !== undefined ? { path: product.path } : {}),
    };
  });
}

export function loadWorkspaceTargetRepos(root: string): TargetRepo[] {
  const seen = new Set<string>();
  const repos: TargetRepo[] = [];
  for (const team of loadConfiguredTeams(root)) {
    for (const repo of loadTargetRepos(root, team)) {
      const key = `${repo.name}\0${repo.repo}`;
      if (seen.has(key)) continue;
      seen.add(key);
      repos.push(repo);
    }
  }
  return repos;
}

export function loadTargetRepos(root: string, team: string): TargetRepo[] {
  const candidates = [
    join(root, "config/teams", team, "team.yaml"),
    join(root, "template/fixtures/demo/config/teams", team, "team.yaml"),
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    const document = parse(readFileSync(file, "utf8")) as { targetRepos?: unknown };
    const repos = parseTeamRepos(document);
    if (repos.length > 0) return enrichRepos(repos, root, team);
  }
  const fromProducts = enrichRepos([], root, team);
  if (fromProducts.length > 0) return fromProducts;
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
    for (const repo of repos) {
      if (repo.path === undefined || repo.path === "") continue;
      const local = join(root, repo.path);
      if (existsSync(local)) return local;
    }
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



export function loadDefaultOwner(root: string): string | undefined {
  const file = join(root, "trio.config.yaml");
  if (!existsSync(file)) return undefined;
  const document = parse(readFileSync(file, "utf8")) as { defaultOwner?: unknown };
  if (typeof document.defaultOwner !== "string") return undefined;
  const owner = document.defaultOwner.trim();
  return /^[a-z][a-z0-9-]{0,31}$/.test(owner) ? owner : undefined;
}

export function loadRepoPathOwnership(root: string, team: string, repoSlug: string): PathOwnershipConfig {
  const teamOwners: TeamPathOwner[] = [];
  const sharedMap = new Map<string, SharedPathRule>();
  let ownedPaths: readonly string[] = [];

  let defaultBranch = "main";
  for (const name of [...new Set([...loadConfiguredTeams(root), ...teamDirs(root), team])]) {
    const repos = loadTargetRepos(root, name);
    const match = repos.find((item) => item.repo === repoSlug) ?? repos.find((item) => item.name === repoSlug);
    if (match === undefined) continue;
    const paths = match.ownedPaths ?? [];
    if (paths.length > 0) teamOwners.push({ team: name, paths });
    if (name === team) {
      ownedPaths = paths;
      defaultBranch = match.defaultBranch;
    }
    for (const rule of match.sharedPaths ?? []) {
      sharedMap.set(rule.path, rule);
    }
  }
  const defaultOwner = loadDefaultOwner(root);
  return {
    team,
    repo: repoSlug,
    ownedPaths,
    teamOwners,
    sharedPaths: [...sharedMap.values()],
    defaultBranch,
    ...(defaultOwner === undefined ? {} : { defaultOwner }),
  };
}

export function resolveDeliveryPathOwnership(team: string, repo: TargetRepo | undefined, configRoot?: string): PathOwnershipConfig | null {
  if (repo === undefined) return null;
  let result: PathOwnershipConfig;
  if (configRoot !== undefined && configRoot !== "") {
    result = loadRepoPathOwnership(configRoot, team, repo.repo);
    if (!existsSync(join(configRoot, "config/teams", team, "team.yaml"))) {
      result = {
        ...result,
        ownedPaths: repo.ownedPaths ?? result.ownedPaths,
        sharedPaths: [...result.sharedPaths, ...(repo.sharedPaths ?? []).filter((rule) => !result.sharedPaths.some((existing) => existing.path === rule.path))],
      };
    }
  } else {
    result = {
      team,
      repo: repo.repo,
      ownedPaths: repo.ownedPaths ?? [],
      teamOwners: (repo.ownedPaths ?? []).length > 0 ? [{ team, paths: repo.ownedPaths ?? [] }] : [],
      sharedPaths: repo.sharedPaths ?? [],
      defaultBranch: repo.defaultBranch,
    };
  }
  const othersOwnPaths = result.teamOwners.some((owner) => owner.team !== team);
  if (result.ownedPaths.length === 0 && result.sharedPaths.length === 0 && !othersOwnPaths) return null;
  return result;
}

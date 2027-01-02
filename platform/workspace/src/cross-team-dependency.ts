import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

import { loadConfiguredTeams, loadDefaultOwner, loadTargetRepos } from "./config.ts";
import { backendCodeRoutes, backendContract, extractFrontendCalls, frontendOwnRoutes, type Call, type Route } from "./contract-analysis.ts";
import { globMatches, PATH_OWNERSHIP_FILE, type PathOwnershipConfig, type SharedPathRule, type TeamPathOwner } from "./path-ownership.ts";
import { discoverSiblingRoots, productSide, readOpenApi, readSiblingContractFile } from "./sibling-contracts.ts";

export const CROSS_TEAM_DEPENDENCY_FILE = ".trio-delivery/cross-team-dependencies.json";
export const SHARED_CROSS_TEAM_FILE = "cross-team-requests.json";

export type ScopeTeam = {
  readonly team: string;
  readonly paths: readonly string[];
};

export type TeamScope = {
  readonly team: string;
  readonly teams: readonly ScopeTeam[];
  readonly sharedPaths: readonly SharedPathRule[];
  readonly defaultOwner?: string;
  readonly backendTeams: readonly string[];
};

export type CrossTeamDependency = {
  readonly sourceTeam: string;
  readonly ownerTeam: string;
  readonly contract: string;
  readonly message: string;
  readonly paths?: readonly string[];
};

export type PlanOption = {
  readonly id: string;
  readonly label: string;
  readonly detail?: string | undefined;
  readonly paths?: readonly string[] | undefined;
};

type SharedRecord = CrossTeamDependency & {
  readonly surfaced?: boolean;
  readonly done?: boolean;
};

const SKIP_DIRS = new Set([".git", "node_modules", "dist", ".next", "coverage", "test-results", ".trio", ".trio-delivery"]);

function normalizePath(input: string): string {
  return input.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function staticPrefixLength(pattern: string): number {
  const norm = normalizePath(pattern);
  const idx = norm.search(/[*?]/);
  return (idx === -1 ? norm : norm.slice(0, idx)).replace(/\/+$/, "").length;
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function listScopeRepoFiles(roots: readonly (string | undefined)[]): string[] {
  const files = new Set<string>();
  for (const root of roots) {
    if (root === undefined || root === "" || !isDir(root)) continue;
    const stack = [root];
    while (stack.length > 0) {
      const dir = stack.pop()!;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else {
          files.add(relative(root, full).replaceAll("\\", "/"));
        }
      }
    }
  }
  return [...files].sort();
}

function isBackendPattern(pattern: string): boolean {
  const norm = normalizePath(pattern);
  return (
    /(?:^|\/)apps\/api(?:\/|$)/.test(norm) ||
    /(?:^|\/)src\/[^/]+\//.test(norm) ||
    /controller\.ts$/.test(norm) ||
    /openapi\.json$/.test(norm) ||
    /api-contract/.test(norm) ||
    /(?:^|\/)app\/api(?:\/|$)/.test(norm)
  );
}

function readCommittedOwnership(root: string): {
  readonly teams: TeamPathOwner[];
  readonly sharedPaths: SharedPathRule[];
  readonly defaultOwner?: string;
} {
  const file = join(root, PATH_OWNERSHIP_FILE);
  if (!existsSync(file)) return { teams: [], sharedPaths: [] };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as {
      teams?: unknown;
      teamOwners?: unknown;
      team?: unknown;
      ownedPaths?: unknown;
      sharedPaths?: unknown;
      defaultOwner?: unknown;
    };
    const list = Array.isArray(parsed.teams) ? parsed.teams : Array.isArray(parsed.teamOwners) ? parsed.teamOwners : [];
    const teams = (list as TeamPathOwner[]).filter((entry) => entry && typeof entry.team === "string" && Array.isArray(entry.paths));
    if (typeof parsed.team === "string" && Array.isArray(parsed.ownedPaths) && !teams.some((entry) => entry.team === parsed.team)) {
      teams.push({ team: parsed.team, paths: parsed.ownedPaths as string[] });
    }
    const sharedPaths = Array.isArray(parsed.sharedPaths)
      ? (parsed.sharedPaths as SharedPathRule[]).filter((rule) => rule && typeof rule.path === "string" && typeof rule.owner === "string")
      : [];
    const defaultOwner = typeof parsed.defaultOwner === "string" && parsed.defaultOwner !== "" ? parsed.defaultOwner : undefined;
    return { teams, sharedPaths, ...(defaultOwner === undefined ? {} : { defaultOwner }) };
  } catch {
    return { teams: [], sharedPaths: [] };
  }
}

export function loadTeamScope(
  team: string,
  roots: readonly (string | undefined)[],
  ownership?: Pick<PathOwnershipConfig, "teamOwners" | "ownedPaths" | "sharedPaths" | "defaultOwner"> | null,
): TeamScope {
  const paths = new Map<string, Set<string>>();
  const shared = new Map<string, SharedPathRule>();
  const backendTeams = new Set<string>();
  let defaultOwner: string | undefined;

  const add = (name: string, list: readonly string[], isBackend = false): void => {
    if (!paths.has(name)) paths.set(name, new Set());
    for (const pattern of list) {
      paths.get(name)!.add(pattern);
      if (isBackendPattern(pattern)) backendTeams.add(name);
    }
    if (isBackend) backendTeams.add(name);
  };

  if (ownership) {
    for (const owner of ownership.teamOwners) add(owner.team, owner.paths);
    add(team, ownership.ownedPaths);
    for (const rule of ownership.sharedPaths ?? []) shared.set(rule.path, rule);
    if (ownership.defaultOwner !== undefined && ownership.defaultOwner !== "") defaultOwner = ownership.defaultOwner;
  }

  const configured = new Set<string>();
  for (const root of roots) {
    if (root === undefined || root === "" || !isDir(root)) continue;
    if (!existsSync(join(root, "config/teams")) && !existsSync(join(root, "trio.config.yaml"))) continue;
    for (const name of loadConfiguredTeams(root)) configured.add(name);
  }
  const configuredOwner = (name: string): boolean => configured.size === 0 || configured.has(name);

  for (const root of roots) {
    if (root === undefined || root === "" || !isDir(root)) continue;
    const committed = readCommittedOwnership(root);
    for (const owner of committed.teams) if (configuredOwner(owner.team)) add(owner.team, owner.paths);
    for (const rule of committed.sharedPaths) if (configuredOwner(rule.owner)) shared.set(rule.path, rule);
    if (defaultOwner === undefined && committed.defaultOwner !== undefined && configuredOwner(committed.defaultOwner)) defaultOwner = committed.defaultOwner;
    if (existsSync(join(root, "config/teams"))) {
      for (const name of loadConfiguredTeams(root)) {
        for (const repo of loadTargetRepos(root, name)) {
          add(name, repo.ownedPaths ?? [], repo.role === "backend");
          for (const rule of repo.sharedPaths ?? []) shared.set(rule.path, rule);
        }
      }
    }
    const configuredDefault = loadDefaultOwner(root);
    if (defaultOwner === undefined && configuredDefault !== undefined) defaultOwner = configuredDefault;
  }

  const teams = [...paths.keys()].sort().map((name) => ({
    team: name,
    paths: [...paths.get(name)!].sort(),
  }));
  return {
    team,
    teams,
    sharedPaths: [...shared.values()].sort((a, b) => a.path.localeCompare(b.path)),
    ...(defaultOwner === undefined ? {} : { defaultOwner }),
    backendTeams: [...backendTeams].sort(),
  };
}

function declaredOwnerOfPath(scope: TeamScope, filePath: string): string | undefined {
  const norm = normalizePath(filePath);
  for (const rule of scope.sharedPaths) {
    if (globMatches(rule.path, norm)) return rule.owner;
  }
  const matches: { team: string; specificity: number }[] = [];
  for (const entry of scope.teams) {
    for (const pattern of entry.paths) {
      if (globMatches(pattern, norm)) {
        matches.push({ team: entry.team, specificity: staticPrefixLength(pattern) });
      }
    }
  }
  if (matches.length > 0) {
    matches.sort((a, b) => b.specificity - a.specificity || (a.team === scope.team ? -1 : b.team === scope.team ? 1 : a.team.localeCompare(b.team)));
    return matches[0]!.team;
  }
  return undefined;
}

export function ownerOfPath(scope: TeamScope, filePath: string): string | undefined {
  return declaredOwnerOfPath(scope, filePath) ?? scope.defaultOwner;
}

function appNamesFromScope(scope: TeamScope, repoFiles: readonly string[]): string[] {
  const names = new Set<string>(["api", "web"]);
  for (const entry of scope.teams) {
    for (const pattern of entry.paths) {
      const m = /^apps\/([a-z0-9-]+)\//i.exec(normalizePath(pattern));
      if (m?.[1]) names.add(m[1]);
    }
  }
  for (const file of repoFiles) {
    const m = /^apps\/([a-z0-9-]+)\//i.exec(normalizePath(file));
    if (m?.[1]) names.add(m[1]);
  }
  return [...names].sort();
}

type RouteOwnership = { readonly kind: "team"; readonly team: string } | { readonly kind: "self" } | { readonly kind: "none" };

function routeOwnership(
  scope: TeamScope,
  routePath: string,
  routes: readonly Route[],
  repoFiles: readonly string[],
): RouteOwnership {
  for (const route of routes) {
    if (route.file !== undefined && pathMatches(route.path, routePath)) {
      const owner = declaredOwnerOfPath(scope, route.file);
      if (owner === scope.team) return { kind: "self" };
      if (owner !== undefined) return { kind: "team", team: owner };
    }
  }

  const clean = routePath.toLowerCase().replace(/^\/+|\/+$/g, "");
  const allSegments = clean.split("/").filter((part) => part !== "" && !/^\{.*\}$/.test(part) && !part.startsWith(":"));
  const resourceSegments = allSegments.filter((seg) => seg !== "api" && !/^v\d+$/.test(seg));
  const apps = appNamesFromScope(scope, repoFiles);

  const candidates = new Set<string>();
  for (const app of apps) {
    if (clean !== "") {
      candidates.add("apps/" + app + "/app/" + clean + "/route.ts");
      candidates.add("apps/" + app + "/src/" + clean + "/index.ts");
    }
    for (const seg of resourceSegments) {
      candidates.add("apps/" + app + "/src/" + seg + "/" + seg + ".controller.ts");
      candidates.add("apps/" + app + "/src/" + seg + "/index.ts");
      candidates.add("apps/" + app + "/app/api/" + seg + "/route.ts");
    }
  }
  if (clean !== "") candidates.add("app/" + clean + "/route.ts");
  for (const seg of resourceSegments) {
    candidates.add("src/" + seg + "/" + seg + ".controller.ts");
  }

  const matched: { team: string; specificity: number }[] = [];
  for (const candidate of candidates) {
    for (const entry of scope.teams) {
      for (const pattern of entry.paths) {
        if (globMatches(pattern, candidate)) {
          matched.push({ team: entry.team, specificity: staticPrefixLength(pattern) });
        }
      }
    }
  }
  if (matched.length === 0) return { kind: "none" };
  matched.sort((a, b) => b.specificity - a.specificity || (a.team === scope.team ? -1 : b.team === scope.team ? 1 : a.team.localeCompare(b.team)));
  const best = matched[0]!;
  return best.team === scope.team ? { kind: "self" } : { kind: "team", team: best.team };
}

export function routeOwner(
  scope: TeamScope,
  routePath: string,
  routes: readonly Route[] = [],
  repoFiles: readonly string[] = [],
): string | undefined {
  const ownership = routeOwnership(scope, routePath, routes, repoFiles);
  return ownership.kind === "team" ? ownership.team : undefined;
}

function isContractPath(path: string): boolean {
  return /(?:^|\/)(?:api-contract|openapi)(?:\/|$|\.)/i.test(normalizePath(path));
}

export function contractOwner(scope: TeamScope): string | undefined {
  const owners = new Set<string>();
  for (const rule of scope.sharedPaths) {
    if (isContractPath(rule.path)) owners.add(rule.owner);
  }
  for (const entry of scope.teams) {
    if (entry.paths.some((pattern) => isContractPath(pattern))) owners.add(entry.team);
  }
  const others = [...owners].filter((team) => team !== scope.team).sort();
  return others[0];
}

function explicitPathsInText(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(/(?:apps|packages|src|tests|e2e|docs)\/[A-Za-z0-9_./\-*]+/g)) {
    const path = match[0].replace(/[.,;:)]+$/, "");
    if (path !== "") found.add(normalizePath(path));
  }
  return [...found].sort();
}

function routesInText(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(/(?:\b(?:GET|POST|PUT|PATCH|DELETE)\s+)?(\/api\/[a-z0-9\-_/{}:.]+)/gi)) {
    const path = match[1]!.replace(/[.,;:)]+$/, "");
    if (path !== "" && !/\.[a-z0-9]+$/i.test(path)) found.add(path);
  }
  return [...found].sort();
}

export function ownedPageNavCandidates(scope: TeamScope): string[] {
  const files = new Set<string>();
  for (const entry of scope.teams) {
    for (const pattern of entry.paths) {
      const norm = normalizePath(pattern);
      if (isPageOrNavFile(norm)) {
        files.add(norm);
        continue;
      }
      const directory = norm.endsWith("/**") ? norm.slice(0, -3) : undefined;
      if (directory !== undefined && /(^|\/)(app|pages)\//.test(directory + "/")) files.add(directory + "/page.tsx");
    }
  }
  return [...files].sort();
}

function isPageOrNavFile(file: string): boolean {
  return /(?:^|\/)(?:page|nav)\.(?:ts|tsx|js|jsx)$/.test(normalizePath(file));
}

function optionTargetsMultiplePages(text: string): boolean {
  return /\b(?:feature|context|section|team|all|every|other)\s+(?:pages?|nav|navigation|entries|modules?)\b|\bpages\b|\bnav(?:igation)?\s+entr(?:y|ies)\b|\bfull\s+(?:product|app|site|shell)\b/i.test(text);
}

function resourcePatternsOwnedByOthers(scope: TeamScope, text: string): { readonly path: string; readonly owner: string }[] {
  const lower = " " + text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() + " ";
  const hits: { path: string; owner: string }[] = [];
  for (const entry of scope.teams) {
    if (entry.team === scope.team) continue;
    for (const pattern of entry.paths) {
      if (!isBackendPattern(pattern)) continue;
      const norm = normalizePath(pattern).replace(/\/\*\*$/, "");
      const seg = norm.split("/").at(-1);
      if (seg === undefined || seg === "" || seg === "api" || seg === "src" || seg === "apps") continue;
      if (lower.includes(" " + seg.toLowerCase() + " ")) {
        hits.push({ path: norm + "/" + seg + ".controller.ts", owner: entry.team });
      }
    }
  }
  return hits;
}

export function optionOutOfScopePaths(
  scope: TeamScope,
  option: PlanOption,
  repoFiles: readonly string[] = [],
): { readonly byOwner: Map<string, string[]>; readonly uncovered: string[] } {
  const byOwner = new Map<string, Set<string>>();
  const uncovered = new Set<string>();
  const addPath = (filePath: string): void => {
    const norm = normalizePath(filePath);
    const owner = ownerOfPath(scope, norm);
    if (owner === scope.team) return;
    if (owner === undefined) {
      uncovered.add(norm);
      return;
    }
    if (!byOwner.has(owner)) byOwner.set(owner, new Set());
    byOwner.get(owner)!.add(norm);
  };

  if (option.paths !== undefined) {
    for (const path of option.paths) addPath(path);
  }

  const text = option.label + " " + (option.detail ?? "");
  for (const path of explicitPathsInText(text)) addPath(path);

  for (const route of routesInText(text)) {
    const owner = routeOwner(scope, route, [], repoFiles);
    if (owner !== undefined && owner !== scope.team) {
      if (!byOwner.has(owner)) byOwner.set(owner, new Set());
      byOwner.get(owner)!.add(route);
    }
  }

  for (const hit of resourcePatternsOwnedByOthers(scope, text)) {
    if (!byOwner.has(hit.owner)) byOwner.set(hit.owner, new Set());
    byOwner.get(hit.owner)!.add(hit.path);
  }

  if (optionTargetsMultiplePages(text)) {
    for (const file of repoFiles) {
      if (!isPageOrNavFile(file)) continue;
      addPath(file);
    }
  }

  return {
    byOwner: new Map([...byOwner.entries()].map(([k, v]) => [k, [...v].sort()])),
    uncovered: [...uncovered].sort(),
  };
}

export function scopePlanOptions<T extends PlanOption>(
  scope: TeamScope,
  options: readonly T[],
  repoFiles: readonly string[] = [],
): {
  readonly kept: T[];
  readonly dependencies: string[];
  readonly outOfScopeByOwner: Map<string, string[]>;
} {
  if (scope.teams.length < 2) return { kept: [...options], dependencies: [], outOfScopeByOwner: new Map() };
  const kept: T[] = [];
  const dependencies: string[] = [];
  const combined = new Map<string, Set<string>>();

  for (const option of options) {
    const check = optionOutOfScopePaths(scope, option, repoFiles);
    if (check.uncovered.length > 0) {
      throw new Error(
        "Fix: " + check.uncovered.join(", ") + " is not covered by any team's ownedPaths and defaultOwner is not set.",
      );
    }
    if (check.byOwner.size === 0) {
      kept.push(option);
      continue;
    }
    const owners = [...check.byOwner.keys()].sort();
    for (const [owner, list] of check.byOwner) {
      if (!combined.has(owner)) combined.set(owner, new Set());
      for (const item of list) combined.get(owner)!.add(item);
    }
    dependencies.push(
      "Dependency on " +
        owners.join(" and ") +
        ': "' +
        option.label +
        '" would touch paths outside team ' +
        scope.team +
        "'s owned paths. It is not offered as an option; a cross-team request goes to " +
        owners.join(" and ") +
        ".",
    );
  }

  return {
    kept,
    dependencies,
    outOfScopeByOwner: new Map([...combined.entries()].map(([k, v]) => [k, [...v].sort()])),
  };
}

function request(
  scope: TeamScope,
  owner: string,
  contract: string,
  message: string,
  paths?: readonly string[],
): CrossTeamDependency {
  return {
    sourceTeam: scope.team,
    ownerTeam: owner,
    contract,
    message,
    ...(paths === undefined || paths.length === 0 ? {} : { paths: [...paths] }),
  };
}

export function planningDependencies(
  scope: TeamScope,
  goal: string,
  repoFiles: readonly string[] = [],
  outOfScopeByOwner: ReadonlyMap<string, readonly string[]> = new Map(),
): CrossTeamDependency[] {
  if (scope.teams.length < 2) return [];
  const byOwner = new Map<string, Set<string>>();
  const addForOwner = (owner: string, items: readonly string[]): void => {
    if (owner === scope.team) return;
    if (!byOwner.has(owner)) byOwner.set(owner, new Set());
    for (const item of items) byOwner.get(owner)!.add(item);
  };

  for (const [owner, items] of outOfScopeByOwner) addForOwner(owner, items);

  const shellGoal = /\b(shell|navigation|nav)\b/i.test(goal);
  if (shellGoal) {
    for (const file of repoFiles) {
      if (!isPageOrNavFile(file)) continue;
      const owner = ownerOfPath(scope, file);
      if (owner === scope.team) continue;
      if (owner === undefined) {
        throw new Error(
          "Fix: " + file + " is not covered by any team's ownedPaths and defaultOwner is not set.",
        );
      }
      addForOwner(owner, [file]);
    }
  }

  for (const route of routesInText(goal)) {
    const owner = routeOwner(scope, route, [], repoFiles);
    if (owner !== undefined && owner !== scope.team) {
      addForOwner(owner, [route]);
    }
  }

  const result: CrossTeamDependency[] = [];
  for (const owner of [...byOwner.keys()].sort()) {
    const items = [...byOwner.get(owner)!].sort();
    const filePaths = items.filter((item) => !item.startsWith("/"));
    const hasNavOrPage = filePaths.some((file) => isPageOrNavFile(file));
    const contract = hasNavOrPage ? "nav entry and page (" + filePaths.join(", ") + ")" : items.join(", ");
    result.push(
      request(
        scope,
        owner,
        contract,
        "Cross-team request from team " +
          scope.team +
          " to team " +
          owner +
          ": please add the " +
          contract +
          " inside your own owned paths. Team " +
          scope.team +
          " planned only inside its own owned paths.",
        filePaths,
      ),
    );
  }
  return result;
}

export function ownershipDependencies(scope: TeamScope, problems: readonly string[]): CrossTeamDependency[] {
  const found = new Map<string, CrossTeamDependency>();
  for (const problem of problems) {
    const ownerMatch =
      /\(owned by ([a-z0-9-]+)\)/.exec(problem) ??
      /shared path owned by team ([a-z0-9-]+)/.exec(problem) ??
      /belongs to defaultOwner ([a-z0-9-]+)/.exec(problem);
    const owner = ownerMatch?.[1];
    if (owner === undefined || owner === scope.team) continue;
    const path = /^Fix: (\S+)/.exec(problem)?.[1] ?? "a file";
    const key = owner + " " + path;
    if (found.has(key)) continue;
    found.set(
      key,
      request(
        scope,
        owner,
        path,
        "Cross-team request: " +
          path +
          " is owned by team " +
          owner +
          ", not team " +
          scope.team +
          ". Team " +
          scope.team +
          " stopped after this attempt instead of retrying. Ask team " +
          owner +
          " to make this change inside its own owned paths.",
        [path],
      ),
    );
  }
  return [...found.values()];
}

export function scopePrompt(scope: TeamScope): string {
  if (scope.teams.length < 2) return "";
  const own = scope.teams.find((entry) => entry.team === scope.team);
  const lines = [
    "Team scope: team " + scope.team + " owns " + ((own?.paths.length ?? 0) > 0 ? own!.paths.join(", ") : "no declared paths") + ".",
    "Offer only options whose paths stay inside team " + scope.team + "'s owned paths. Include a paths array on each option listing the files it would touch.",
  ];
  for (const entry of scope.teams) {
    if (entry.team === scope.team) continue;
    lines.push(
      "Team " +
        entry.team +
        " owns " +
        (entry.paths.join(", ") || "no declared paths") +
        ". Describe any need for those paths as a dependency on " +
        entry.team +
        ", not as an option.",
    );
  }
  return lines.join("\n");
}

function backendRoutes(checkout: string, dataDir?: string): Route[] {
  const routes: Route[] = [];
  if (productSide(checkout) === "backend") {
    routes.push(...backendContract(readOpenApi(checkout), backendCodeRoutes(checkout)));
  }
  const sibling = readSiblingContractFile(checkout);
  for (const backend of sibling?.backends ?? []) {
    routes.push(...(backend.routes ?? backendContract(backend.openapi, [])));
  }
  for (const root of discoverSiblingRoots(checkout, dataDir)) {
    if (productSide(root.root) === "backend") routes.push(...backendContract(readOpenApi(root.root), backendCodeRoutes(root.root)));
  }
  return routes;
}

function pathMatches(routePath: string, callPath: string): boolean {
  const a = routePath.split("/").filter((part) => part !== "");
  const b = callPath.split("/").filter((part) => part !== "");
  if (a.length !== b.length) return false;
  return a.every((part, index) => /^\{.*\}$/.test(part) || part.startsWith(":") || /^\{.*\}$/.test(b[index]!) || part === b[index]);
}

function served(routes: readonly Route[], call: { method: string; path: string }): boolean {
  return routes.some((route) => route.method === call.method && pathMatches(route.path, call.path));
}

function dependency(scope: TeamScope, owner: string, contract: string): CrossTeamDependency {
  return {
    sourceTeam: scope.team,
    ownerTeam: owner,
    contract,
    message:
      "Cross-team dependency: " +
      contract +
      " belongs to team " +
      owner +
      ", which has not built it yet. Team " +
      scope.team +
      " stopped after this attempt instead of retrying or pointing the call at a different route. Ask team " +
      owner +
      " to add " +
      contract +
      ", then deliver again.",
  };
}

export const UNOWNED_ROUTE_FAILURE = "is missing and no team owns its route or the contract or openapi path";

export class UnownedRouteError extends Error {
  readonly dependencies: readonly CrossTeamDependency[];

  constructor(message: string, dependencies: readonly CrossTeamDependency[]) {
    super(message);
    this.name = "UnownedRouteError";
    this.dependencies = dependencies;
  }
}

function workspacePackageNames(roots: readonly string[]): Set<string> {
  const names = new Set<string>();
  for (const root of roots) {
    for (const rel of listScopeRepoFiles([root])) {
      if (rel !== "package.json" && !rel.endsWith("/package.json")) continue;
      try {
        const parsed = JSON.parse(readFileSync(join(root, rel), "utf8")) as { name?: unknown };
        if (typeof parsed.name === "string" && parsed.name !== "") names.add(parsed.name);
      } catch {
        continue;
      }
    }
  }
  return names;
}

function existingRoutePaths(roots: readonly string[], routes: readonly Route[]): string[] {
  const paths = new Set<string>(routes.map((route) => route.path));
  for (const root of roots) {
    for (const route of frontendOwnRoutes(root)) paths.add(route.path);
    for (const route of backendCodeRoutes(root)) paths.add(route.path);
  }
  return [...paths];
}

function contractDependency(scope: TeamScope, owner: string, contract: string): CrossTeamDependency {
  return {
    sourceTeam: scope.team,
    ownerTeam: owner,
    contract,
    message:
      "Cross-team dependency: " +
      contract +
      " is missing and no team owns its route. Team " +
      owner +
      " owns the contract path. Team " +
      scope.team +
      " stopped after this attempt instead of retrying or pointing the call at a different route. Ask team " +
      owner +
      " to define " +
      contract +
      " and give it an owner, then deliver again.",
  };
}

export function crossTeamDependencies(input: {
  readonly checkout: string;
  readonly scope: TeamScope;
  readonly dataDir?: string | undefined;
  readonly requestText?: string;
  readonly observedCalls?: readonly Call[];
}): CrossTeamDependency[] {
  const scope = input.scope;
  if (scope.teams.length < 2) return [];
  const routes = backendRoutes(input.checkout, input.dataDir);
  if (routes.length === 0 && readSiblingContractFile(input.checkout) === undefined) return [];
  const roots = [input.checkout, ...siblingScopeRoots(input.checkout, input.dataDir)];
  const repoFiles = listScopeRepoFiles(roots);
  const found = new Map<string, CrossTeamDependency>();
  const unowned = new Set<string>();
  const contract = contractOwner(scope);
  const consider = (method: string, path: string): void => {
    const ownership = routeOwnership(scope, path, routes, repoFiles);
    if (ownership.kind === "self") return;
    const name = method + " " + path;
    if (ownership.kind === "team") {
      found.set(ownership.team + " " + name, dependency(scope, ownership.team, name));
      return;
    }
    if (contract !== undefined && contract !== scope.team) {
      found.set(contract + " " + name, contractDependency(scope, contract, name));
      return;
    }
    unowned.add(name);
  };
  const current = extractFrontendCalls(input.checkout);
  const calls = [...current];
  for (const call of input.observedCalls ?? []) {
    if (!calls.some((item) => item.method === call.method && item.path === call.path)) calls.push(call);
  }
  const ownRoutes = roots.flatMap((root) => frontendOwnRoutes(root));
  for (const call of calls) {
    if (served(routes, call)) continue;
    if (ownRoutes.some((route) => route.method === call.method && pathMatches(route.path, call.path))) continue;
    consider(call.method, call.path);
  }
  const packages = workspacePackageNames(roots);
  const existing = existingRoutePaths(roots, routes);
  let text = input.requestText ?? "";
  for (const name of [...packages].filter((item) => item.startsWith("@")).sort((a, b) => b.length - a.length)) {
    let start = text.indexOf(name);
    while (start >= 0) {
      let end = start + name.length;
      while (end < text.length && /[A-Za-z0-9_/-]/.test(text[end]!)) end += 1;
      text = text.slice(0, start) + " ".repeat(end - start) + text.slice(end);
      start = text.indexOf(name, end);
    }
  }
  for (const match of text.matchAll(/(?:\b(GET|POST|PUT|PATCH|DELETE)\s+)?(\/[a-z0-9\-_/{}:.]+)/gi)) {
    const path = match[2]!.replace(/[.,;:]+$/, "");
    if (path === "" || path === "/") continue;
    const method = (match[1] ?? "GET").toUpperCase();
    const slash = (match.index ?? 0) + match[0].indexOf(path);
    const before = slash > 0 ? text[slash - 1]! : "";
    if (/[A-Za-z0-9_@.\/-]/.test(before)) continue;
    if (existing.some((route) => pathMatches(route, path))) continue;
    if (served(routes, { method, path }) && match[1] !== undefined) continue;
    if (routes.some((route) => pathMatches(route.path, path))) continue;
    if (/\.[a-z0-9]+$/i.test(path) || path.startsWith("/apps/")) continue;
    if (calls.some((call) => pathMatches(path, call.path))) continue;
    consider(method, path);
  }
  const dependencies = [...found.values()];
  if (unowned.size > 0) {
    throw new UnownedRouteError(
      "Fix: " +
        [...unowned].sort().join(", ") +
        " " +
        UNOWNED_ROUTE_FAILURE +
        ". Give the route an owner, or give packages/api-contract or the openapi path an owner, in path ownership, then deliver again.",
      dependencies,
    );
  }
  return dependencies;
}

function atomicWriteJson(targetPath: string, value: unknown): void {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tempPath = join(dir, ".tmp-" + String(process.pid) + "-" + randomUUID() + ".json");
  writeFileSync(tempPath, JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
  renameSync(tempPath, targetPath);
}

function isDependencyRecord(value: unknown): value is SharedRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.sourceTeam === "string" &&
    typeof rec.ownerTeam === "string" &&
    typeof rec.contract === "string" &&
    typeof rec.message === "string"
  );
}

function readRecordsStrict(path: string): SharedRecord[] {
  if (!existsSync(path)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error("Fix: " + path + " is malformed JSON (" + detail + "). Repair or remove it before continuing.");
  }
  if (!Array.isArray(parsed) || !parsed.every(isDependencyRecord)) {
    throw new Error("Fix: " + path + " must contain a JSON array of cross-team request records. Repair or remove it before continuing.");
  }
  return parsed;
}

function assertNoSelfRequests(records: readonly CrossTeamDependency[]): void {
  for (const item of records) {
    if (item.sourceTeam === item.ownerTeam) {
      throw new Error("Fix: team " + item.sourceTeam + " cannot raise a cross-team request to itself (" + item.contract + "). Give this work to another team, then deliver again.");
    }
  }
}

export function recordCrossTeamDependencies(checkout: string, dependencies: readonly CrossTeamDependency[]): string {
  assertNoSelfRequests(dependencies);
  const path = join(checkout, CROSS_TEAM_DEPENDENCY_FILE);
  const previous = readRecordsStrict(path);
  const merged = [...previous];
  for (const item of dependencies) {
    if (!merged.some((entry) => entry.ownerTeam === item.ownerTeam && entry.contract === item.contract)) merged.push(item);
  }
  assertNoSelfRequests(merged);
  atomicWriteJson(path, merged);
  return path;
}

function readShared(dataDir: string): SharedRecord[] {
  return readRecordsStrict(join(dataDir, SHARED_CROSS_TEAM_FILE));
}

function writeShared(dataDir: string, records: readonly SharedRecord[]): void {
  assertNoSelfRequests(records);
  atomicWriteJson(join(dataDir, SHARED_CROSS_TEAM_FILE), records);
}

function sameRequest(a: CrossTeamDependency, b: CrossTeamDependency): boolean {
  return a.sourceTeam === b.sourceTeam && a.ownerTeam === b.ownerTeam && a.contract === b.contract;
}

function isWritableCheckout(checkout: string): boolean {
  if (checkout === "" || !existsSync(checkout)) return false;
  try {
    if (!statSync(checkout).isDirectory()) return false;
    accessSync(checkout, constants.W_OK);
    return existsSync(join(checkout, ".git"));
  } catch {
    return false;
  }
}

export function recordSharedDependencies(dataDir: string | undefined, dependencies: readonly CrossTeamDependency[]): void {
  if (dependencies.length === 0 || dataDir === undefined || dataDir === "") return;
  assertNoSelfRequests(dependencies);
  const records = readShared(dataDir);
  for (const item of dependencies) {
    if (!records.some((entry) => sameRequest(entry, item))) records.push(item);
  }
  writeShared(dataDir, records);
}

export function recordDependencies(checkout: string, dataDir: string | undefined, dependencies: readonly CrossTeamDependency[]): void {
  if (dependencies.length === 0) return;
  assertNoSelfRequests(dependencies);
  if (isWritableCheckout(checkout)) recordCrossTeamDependencies(checkout, dependencies);
  if (dataDir === undefined || dataDir === "") return;
  const records = readShared(dataDir);
  for (const item of dependencies) {
    if (!records.some((entry) => sameRequest(entry, item))) records.push(item);
  }
  writeShared(dataDir, records);
}

export function dependenciesFrom(dataDir: string | undefined, sourceTeam: string): CrossTeamDependency[] {
  if (dataDir === undefined || dataDir === "") return [];
  return readShared(dataDir).filter((entry) => entry.sourceTeam === sourceTeam);
}

export function surfaceIncomingRequests(dataDir: string | undefined, team: string): CrossTeamDependency[] {
  if (dataDir === undefined || dataDir === "") return [];
  const records = readShared(dataDir);
  const incoming = records.filter((entry) => entry.ownerTeam === team && entry.sourceTeam !== team && entry.surfaced !== true && entry.done !== true);
  if (incoming.length === 0) return [];
  writeShared(dataDir, records.map((entry) => (incoming.includes(entry) ? { ...entry, surfaced: true } : entry)));
  return incoming;
}

export function pendingIncomingRequests(dataDir: string | undefined, team: string): CrossTeamDependency[] {
  if (dataDir === undefined || dataDir === "") return [];
  return readShared(dataDir).filter((entry) => entry.ownerTeam === team && entry.sourceTeam !== team && entry.done !== true);
}

function requestFulfilled(
  entry: SharedRecord,
  changedSet: ReadonlySet<string>,
  routes: readonly Route[],
): boolean {
  if (entry.paths !== undefined && entry.paths.length > 0) {
    return entry.paths.every((path) => changedSet.has(normalizePath(path)));
  }
  const routeMatch = /^(GET|POST|PUT|PATCH|DELETE)\s+(\/\S+)$/.exec(entry.contract.trim());
  if (routeMatch !== null) {
    return served(routes, { method: routeMatch[1]!, path: routeMatch[2]! });
  }
  if (entry.contract.includes("/") && !entry.contract.includes(" ")) {
    return changedSet.has(normalizePath(entry.contract));
  }
  return false;
}

export function completeFulfilledRequests(
  dataDir: string | undefined,
  team: string,
  changedFiles: readonly string[],
  checkout?: string,
): number {
  if (dataDir === undefined || dataDir === "") return 0;
  const records = readShared(dataDir);
  const changedSet = new Set(changedFiles.map(normalizePath));
  const routes = checkout !== undefined && checkout !== "" ? backendRoutes(checkout, dataDir) : [];
  let closed = 0;
  const next = records.map((entry) => {
    if (entry.ownerTeam !== team || entry.sourceTeam === team || entry.done === true) return entry;
    if (!requestFulfilled(entry, changedSet, routes)) return entry;
    closed += 1;
    return { ...entry, done: true };
  });
  if (closed > 0) writeShared(dataDir, next);
  return closed;
}

export function incomingRequestText(team: string, items: readonly CrossTeamDependency[]): string {
  const sources = [...new Set(items.map((item) => item.sourceTeam))].sort();
  return (
    "Cross-team request for team " +
    team +
    " from team " +
    sources.join(" and ") +
    ": " +
    items.map((item) => item.contract).join("; ") +
    ". This work is inside team " +
    team +
    "'s owned paths. Approve the plan to build it."
  );
}

export function outgoingRequestText(items: readonly CrossTeamDependency[]): string {
  return items.map((item) => item.message).join("\n");
}

export function siblingScopeRoots(checkout: string, dataDir?: string | undefined): string[] {
  return discoverSiblingRoots(checkout, dataDir).map((root) => root.root);
}

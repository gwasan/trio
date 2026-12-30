import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { loadConfiguredTeams, loadTargetRepos } from "./config.ts";
import { backendCodeRoutes, backendContract, extractFrontendCalls, type Call, type Route } from "./contract-analysis.ts";
import { globMatches, PATH_OWNERSHIP_FILE, type TeamPathOwner } from "./path-ownership.ts";
import { discoverSiblingRoots, productSide, readOpenApi, readSiblingContractFile } from "./sibling-contracts.ts";

export const CROSS_TEAM_DEPENDENCY_FILE = ".trio-delivery/cross-team-dependencies.json";

export type ScopeTeam = {
  readonly team: string;
  readonly paths: readonly string[];
  readonly contexts: readonly string[];
};

export type TeamScope = {
  readonly team: string;
  readonly teams: readonly ScopeTeam[];
};

export type CrossTeamDependency = {
  readonly sourceTeam: string;
  readonly ownerTeam: string;
  readonly contract: string;
  readonly message: string;
};

export type PlanOption = { readonly id: string; readonly label: string; readonly detail?: string | undefined };

const GENERIC_SEGMENTS = new Set(["app", "apps", "src", "tests", "test", "e2e", "web", "api", "shared", "components", "lib", "public", "pages"]);

function contextOf(pattern: string): string | undefined {
  const parts = pattern.replaceAll("\\", "/").split("/").filter((part) => part !== "");
  if (parts.length < 5 || parts[0] !== "apps" || parts[4] !== "**") return undefined;
  const context = parts[3]!;
  return /^[a-z][a-z0-9-]*$/.test(context) && !GENERIC_SEGMENTS.has(context) ? context : undefined;
}

function committedTeams(root: string): TeamPathOwner[] {
  const file = join(root, PATH_OWNERSHIP_FILE);
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { teams?: unknown; teamOwners?: unknown; team?: unknown; ownedPaths?: unknown };
    const list = Array.isArray(parsed.teams) ? parsed.teams : Array.isArray(parsed.teamOwners) ? parsed.teamOwners : [];
    const teams = (list as TeamPathOwner[]).filter((entry) => entry && typeof entry.team === "string" && Array.isArray(entry.paths));
    if (typeof parsed.team === "string" && Array.isArray(parsed.ownedPaths) && !teams.some((entry) => entry.team === parsed.team)) {
      teams.push({ team: parsed.team, paths: parsed.ownedPaths as string[] });
    }
    return teams;
  } catch {
    return [];
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function loadTeamScope(team: string, roots: readonly (string | undefined)[], ownership?: { readonly teamOwners: readonly TeamPathOwner[]; readonly ownedPaths: readonly string[] } | null): TeamScope {
  const paths = new Map<string, Set<string>>();
  const contexts = new Map<string, Set<string>>();
  const add = (name: string, list: readonly string[], extra: readonly string[] = []): void => {
    if (!paths.has(name)) paths.set(name, new Set());
    if (!contexts.has(name)) contexts.set(name, new Set());
    for (const pattern of list) {
      paths.get(name)!.add(pattern);
      const context = contextOf(pattern);
      if (context !== undefined) contexts.get(name)!.add(context);
    }
    for (const context of extra) contexts.get(name)!.add(context);
  };
  if (ownership) {
    for (const owner of ownership.teamOwners) add(owner.team, owner.paths);
    add(team, ownership.ownedPaths);
  }
  for (const root of roots) {
    if (root === undefined || root === "" || !isDir(root)) continue;
    for (const owner of committedTeams(root)) add(owner.team, owner.paths);
    if (existsSync(join(root, "config/teams"))) {
      for (const name of loadConfiguredTeams(root)) {
        for (const repo of loadTargetRepos(root, name)) add(name, repo.ownedPaths ?? [], repo.contexts ?? []);
      }
    }
  }
  const teams = [...paths.keys()].sort().map((name) => ({
    team: name,
    paths: [...paths.get(name)!].sort(),
    contexts: [...contexts.get(name)!].sort(),
  }));
  return { team, teams };
}

function words(text: string): string {
  return " " + text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() + " ";
}

function mentions(text: string, token: string): boolean {
  const phrase = words(token).trim();
  return phrase !== "" && words(text).includes(" " + phrase + " ");
}

export function outOfScopeOwners(scope: TeamScope, text: string): string[] {
  const own = scope.teams.find((entry) => entry.team === scope.team);
  const ownTokens = new Set([...(own?.contexts ?? [])]);
  const owners = new Set<string>();
  for (const entry of scope.teams) {
    if (entry.team === scope.team) continue;
    const tokens = [entry.team, ...entry.contexts].filter((token) => !ownTokens.has(token) && token !== scope.team);
    if (tokens.some((token) => mentions(text, token))) owners.add(entry.team);
  }
  return [...owners].sort();
}

function spansEveryContext(text: string): boolean {
  return /\b(full|whole|entire|complete)\b[^.\n]{0,40}\b(product|shell|app|site)\b/i.test(text) || /\b(all|every|each)\b[^.\n]{0,30}\b(teams?|contexts?|sections?|pages?)\b/i.test(text);
}

function pathOwnersInText(scope: TeamScope, text: string): string[] {
  const owners = new Set<string>();
  const own = scope.teams.find((entry) => entry.team === scope.team);
  for (const match of text.matchAll(/(?:apps|packages|src|tests|e2e)\/[A-Za-z0-9_./\-*]+/g)) {
    const path = match[0].replace(/[.,;:)]+$/, "");
    if ((own?.paths ?? []).some((pattern) => globMatches(pattern, path))) continue;
    for (const entry of scope.teams) {
      if (entry.team === scope.team) continue;
      if (entry.paths.some((pattern) => globMatches(pattern, path))) owners.add(entry.team);
    }
  }
  return [...owners].sort();
}

export function optionOutOfScopeOwners(scope: TeamScope, text: string): string[] {
  const owners = new Set([...outOfScopeOwners(scope, text), ...pathOwnersInText(scope, text)]);
  if (spansEveryContext(text)) {
    for (const entry of scope.teams) {
      if (entry.team !== scope.team && entry.paths.length > 0) owners.add(entry.team);
    }
  }
  return [...owners].sort();
}

export function scopePlanOptions<T extends PlanOption>(scope: TeamScope, options: readonly T[]): { readonly kept: T[]; readonly dependencies: string[]; readonly owners: string[] } {
  if (scope.teams.length < 2) return { kept: [...options], dependencies: [], owners: [] };
  const kept: T[] = [];
  const dependencies: string[] = [];
  const allOwners = new Set<string>();
  for (const option of options) {
    const owners = optionOutOfScopeOwners(scope, option.label + " " + (option.detail ?? ""));
    if (owners.length === 0) {
      kept.push(option);
      continue;
    }
    for (const owner of owners) allOwners.add(owner);
    dependencies.push(
      "Dependency on " + owners.join(" and ") + ": \"" + option.label + "\" needs work outside team " + scope.team + "'s owned paths. It is not offered as an option; a cross-team request goes to " + owners.join(" and ") + ".",
    );
  }
  return { kept, dependencies, owners: [...allOwners].sort() };
}

function request(scope: TeamScope, owner: string, contract: string, message: string): CrossTeamDependency {
  return { sourceTeam: scope.team, ownerTeam: owner, contract, message };
}

export function planningDependencies(scope: TeamScope, goal: string, removedOwners: readonly string[] = []): CrossTeamDependency[] {
  if (scope.teams.length < 2) return [];
  const owners = new Set([...optionOutOfScopeOwners(scope, goal), ...removedOwners]);
  const shell = /\b(shell|navigation|nav)\b/i.test(goal);
  if (shell) {
    for (const entry of scope.teams) {
      if (entry.team !== scope.team && entry.contexts.length > 0) owners.add(entry.team);
    }
  }
  const result: CrossTeamDependency[] = [];
  for (const owner of [...owners].sort()) {
    const entry = scope.teams.find((item) => item.team === owner);
    const contexts = entry?.contexts ?? [];
    const contract = shell && contexts.length > 0
      ? "nav entry and page for " + contexts.join(", ")
      : "work in " + ((entry?.paths ?? []).join(", ") || "team " + owner + "'s owned paths");
    result.push(request(
      scope,
      owner,
      contract,
      "Cross-team request from team " + scope.team + " to team " + owner + ": please add the " + contract + " inside your own owned paths. Team " + scope.team + " planned only inside its own owned paths.",
    ));
  }
  return result;
}

export function ownershipDependencies(scope: TeamScope, problems: readonly string[]): CrossTeamDependency[] {
  const found = new Map<string, CrossTeamDependency>();
  for (const problem of problems) {
    const ownerMatch = /\(owned by ([a-z0-9-]+)\)/.exec(problem) ?? /shared path owned by team ([a-z0-9-]+)/.exec(problem) ?? /belongs to defaultOwner ([a-z0-9-]+)/.exec(problem);
    const owner = ownerMatch?.[1];
    if (owner === undefined || owner === scope.team) continue;
    const path = /^Fix: (\S+)/.exec(problem)?.[1] ?? "a file";
    const key = owner + " " + path;
    if (found.has(key)) continue;
    found.set(key, request(
      scope,
      owner,
      path,
      "Cross-team request: " + path + " is owned by team " + owner + ", not team " + scope.team + ". Team " + scope.team + " stopped after this attempt instead of retrying. Ask team " + owner + " to make this change inside its own owned paths.",
    ));
  }
  return [...found.values()];
}

export function scopePrompt(scope: TeamScope): string {
  if (scope.teams.length < 2) return "";
  const own = scope.teams.find((entry) => entry.team === scope.team);
  const lines = [
    "Team scope: team " + scope.team + " owns " + ((own?.paths.length ?? 0) > 0 ? own!.paths.join(", ") : "no declared paths") + ".",
    "Offer only options that stay inside team " + scope.team + "'s owned paths and contexts. Do not offer work that belongs to another team, such as a full product plan that wires in other teams' features.",
  ];
  for (const entry of scope.teams) {
    if (entry.team === scope.team) continue;
    lines.push("Team " + entry.team + " owns " + (entry.paths.join(", ") || "no declared paths") + (entry.contexts.length > 0 ? " (contexts: " + entry.contexts.join(", ") + ")" : "") + ". Describe any need for that work as a dependency on " + entry.team + ", not as an option.");
  }
  return lines.join("\n");
}

function routeOwner(scope: TeamScope, routePath: string): string | undefined {
  const segments = routePath.toLowerCase().split("/").filter((part) => part !== "" && !/^\{.*\}$/.test(part) && !part.startsWith(":"));
  const owners = new Set<string>();
  for (const entry of scope.teams) {
    if (entry.contexts.some((context) => segments.includes(context))) owners.add(entry.team);
  }
  if (owners.size === 0 || owners.has(scope.team)) return undefined;
  return [...owners].sort()[0];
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
      "Cross-team dependency: " + contract + " belongs to team " + owner + ", which has not built it yet. Team " + scope.team +
      " stopped after this attempt instead of retrying or pointing the call at a different route. Ask team " + owner + " to add " + contract + ", then deliver again.",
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
  const found = new Map<string, CrossTeamDependency>();
  const current = extractFrontendCalls(input.checkout);
  const calls = [...current];
  for (const call of input.observedCalls ?? []) {
    if (!calls.some((item) => item.method === call.method && item.path === call.path)) calls.push(call);
  }
  for (const call of calls) {
    if (served(routes, call)) continue;
    const owner = routeOwner(scope, call.path);
    if (owner === undefined) continue;
    const contract = call.method + " " + call.path;
    found.set(owner + " " + contract, dependency(scope, owner, contract));
  }
  const requested = [...(input.requestText ?? "").matchAll(/(?:\b(GET|POST|PUT|PATCH|DELETE)\s+)?(\/[a-z0-9\-_/{}:.]+)/gi)];
  for (const match of requested) {
    const path = match[2]!.replace(/[.,;:]+$/, "");
    const method = (match[1] ?? "GET").toUpperCase();
    if (served(routes, { method, path }) && match[1] !== undefined) continue;
    if (routes.some((route) => pathMatches(route.path, path))) continue;
    if (/\.[a-z0-9]+$/i.test(path) || path.startsWith("/apps/")) continue;
    const owner = routeOwner(scope, path);
    if (owner === undefined) continue;
    if (calls.some((call) => pathMatches(path, call.path))) continue;
    const contract = method + " " + path;
    found.set(owner + " " + contract, dependency(scope, owner, contract));
  }
  return [...found.values()];
}

export function recordCrossTeamDependencies(checkout: string, dependencies: readonly CrossTeamDependency[]): string {
  const path = join(checkout, CROSS_TEAM_DEPENDENCY_FILE);
  mkdirSync(dirname(path), { recursive: true });
  let previous: CrossTeamDependency[] = [];
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
      if (Array.isArray(parsed)) previous = parsed as CrossTeamDependency[];
    } catch {
      previous = [];
    }
  }
  const merged = [...previous];
  for (const item of dependencies) {
    if (!merged.some((entry) => entry.ownerTeam === item.ownerTeam && entry.contract === item.contract)) merged.push(item);
  }
  writeFileSync(path, JSON.stringify(merged, null, 2) + "\n");
  return path;
}

export const SHARED_CROSS_TEAM_FILE = "cross-team-requests.json";

type SharedRecord = CrossTeamDependency & { readonly surfaced?: boolean; readonly done?: boolean };

function readShared(dataDir: string): SharedRecord[] {
  const path = join(dataDir, SHARED_CROSS_TEAM_FILE);
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return Array.isArray(parsed) ? (parsed as SharedRecord[]) : [];
  } catch {
    return [];
  }
}

function writeShared(dataDir: string, records: readonly SharedRecord[]): void {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, SHARED_CROSS_TEAM_FILE), JSON.stringify(records, null, 2) + "\n");
}

function sameRequest(a: CrossTeamDependency, b: CrossTeamDependency): boolean {
  return a.sourceTeam === b.sourceTeam && a.ownerTeam === b.ownerTeam && a.contract === b.contract;
}

export function recordDependencies(checkout: string, dataDir: string | undefined, dependencies: readonly CrossTeamDependency[]): void {
  if (dependencies.length === 0) return;
  recordCrossTeamDependencies(checkout, dependencies);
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
  const incoming = records.filter((entry) => entry.ownerTeam === team && entry.sourceTeam !== team && entry.surfaced !== true);
  if (incoming.length === 0) return [];
  writeShared(dataDir, records.map((entry) => (incoming.includes(entry) ? { ...entry, surfaced: true } : entry)));
  return incoming;
}

export function pendingIncomingRequests(dataDir: string | undefined, team: string): CrossTeamDependency[] {
  if (dataDir === undefined || dataDir === "") return [];
  return readShared(dataDir).filter((entry) => entry.ownerTeam === team && entry.sourceTeam !== team && entry.done !== true);
}

export function completeIncomingRequests(dataDir: string | undefined, team: string): void {
  if (dataDir === undefined || dataDir === "") return;
  const records = readShared(dataDir);
  if (!records.some((entry) => entry.ownerTeam === team && entry.sourceTeam !== team && entry.done !== true)) return;
  writeShared(dataDir, records.map((entry) => (entry.ownerTeam === team && entry.sourceTeam !== team ? { ...entry, done: true } : entry)));
}

export function incomingRequestText(team: string, items: readonly CrossTeamDependency[]): string {
  const sources = [...new Set(items.map((item) => item.sourceTeam))].sort();
  return "Cross-team request for team " + team + " from team " + sources.join(" and ") + ": " + items.map((item) => item.contract).join("; ") + ". This work is inside team " + team + "'s owned paths. Approve the plan to build it.";
}

export function outgoingRequestText(items: readonly CrossTeamDependency[]): string {
  return items.map((item) => item.message).join("\n");
}

export function siblingScopeRoots(checkout: string, dataDir?: string | undefined): string[] {
  return discoverSiblingRoots(checkout, dataDir).map((root) => root.root);
}

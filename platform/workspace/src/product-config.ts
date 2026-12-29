import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parse } from "yaml";

import { productRoleSchema, productStackSchema, type TargetRepo } from "./schema.ts";

export type ProductRole = "frontend" | "backend" | "fullstack";

export type ProductRepo = TargetRepo & {
  readonly role: ProductRole;
  readonly stack: string;
  readonly teams?: readonly string[];
};

export type RoleModels = {
  readonly chat?: string;
  readonly engineer?: string;
  readonly chief_of_staff?: string;
  readonly tester?: string;
};

export type ProductWorkspace = {
  readonly products: readonly ProductRepo[];
  readonly teamRepos: Readonly<Record<string, readonly string[]>>;
  readonly roleModels: RoleModels;
  readonly models: readonly string[];
};

const NAME = /^[a-z][a-z0-9-]{0,63}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BRANCH = /^[A-Za-z0-9._/-]{1,128}$/;
const TEAM = /^[a-z][a-z0-9-]{0,31}$/;
const MODEL = /^[a-z0-9][a-z0-9._:-]{0,127}$/;
const PATH = /^[A-Za-z0-9._/-]{1,128}$/;

function asRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function defaultStack(role: ProductRole): string {
  if (role === "frontend") return "nextjs";
  if (role === "backend") return "nestjs";
  return "node";
}

function parseRole(value: unknown, fallback: ProductRole): ProductRole {
  const parsed = productRoleSchema.safeParse(value);
  return parsed.success ? parsed.data : fallback;
}

function parseStack(value: unknown, role: ProductRole): string {
  const parsed = productStackSchema.safeParse(value);
  return parsed.success ? parsed.data : defaultStack(role);
}

function parseProductEntry(entry: unknown, fallbackRole: ProductRole): ProductRepo | undefined {
  const row = asRecord(entry);
  const name = typeof row.name === "string" ? row.name : "";
  const repo = typeof row.repo === "string" ? row.repo : "";
  const defaultBranch = typeof row.defaultBranch === "string" && row.defaultBranch !== "" ? row.defaultBranch : "main";
  if (!NAME.test(name) || !REPO.test(repo) || !BRANCH.test(defaultBranch) || defaultBranch.includes("..")) return undefined;
  const role = parseRole(row.role, fallbackRole);
  const stack = parseStack(row.stack, role);
  const teams = Array.isArray(row.teams)
    ? row.teams.filter((item): item is string => typeof item === "string" && TEAM.test(item))
    : undefined;
  const path = typeof row.path === "string" && PATH.test(row.path) && !row.path.includes("..") ? row.path : undefined;
  const contexts = Array.isArray(row.contexts)
    ? row.contexts.filter((item): item is string => typeof item === "string" && NAME.test(item))
    : undefined;
  const deployUrl = typeof row.deployUrl === "string" && /^https:\/\/\S+$/.test(row.deployUrl) ? row.deployUrl : undefined;
  return {
    name,
    repo,
    defaultBranch,
    role,
    stack,
    ...(path === undefined ? {} : { path }),
    ...(deployUrl === undefined ? {} : { deployUrl }),
    ...(teams === undefined || teams.length === 0 ? {} : { teams }),
    ...(contexts === undefined || contexts.length === 0 ? {} : { contexts }),
  };
}

function parseProductList(value: unknown): ProductRepo[] {
  if (!Array.isArray(value)) return [];
  const products: ProductRepo[] = [];
  const names = new Set<string>();
  for (const entry of value) {
    const parsed = parseProductEntry(entry, "fullstack");
    if (parsed === undefined || names.has(parsed.name)) continue;
    names.add(parsed.name);
    products.push(parsed);
  }
  return products;
}

function parseTeamRepos(value: unknown): Record<string, readonly string[]> {
  const row = asRecord(value);
  const mapped: Record<string, readonly string[]> = {};
  for (const [team, repos] of Object.entries(row)) {
    if (!TEAM.test(team) || !Array.isArray(repos)) continue;
    const names = repos.filter((item): item is string => typeof item === "string" && NAME.test(item));
    if (names.length > 0) mapped[team] = names;
  }
  return mapped;
}

function parseModels(value: unknown): { models: string[]; roleModels: RoleModels } {
  if (Array.isArray(value)) {
    return {
      models: value.filter((item): item is string => typeof item === "string" && MODEL.test(item)),
      roleModels: {},
    };
  }
  const row = asRecord(value);
  const roleModels: { chat?: string; engineer?: string; chief_of_staff?: string; tester?: string } = {};
  for (const key of ["chat", "engineer", "chief_of_staff", "tester"] as const) {
    const named = row[key];
    if (typeof named === "string" && MODEL.test(named)) roleModels[key] = named;
  }
  const models = [roleModels.chat, roleModels.engineer, roleModels.chief_of_staff, roleModels.tester].filter(
    (item): item is string => item !== undefined,
  );
  return { models: [...new Set(models)], roleModels };
}

function parseRoleModels(value: unknown, fallback: RoleModels): RoleModels {
  const row = asRecord(value);
  const next: { chat?: string; engineer?: string; chief_of_staff?: string; tester?: string } = { ...fallback };
  for (const key of ["chat", "engineer", "chief_of_staff", "tester"] as const) {
    const named = row[key];
    if (typeof named === "string" && MODEL.test(named)) next[key] = named;
  }
  return next;
}

export function parseProductWorkspace(text: string): ProductWorkspace {
  let document: unknown = {};
  try {
    document = text.trim() === "" ? {} : parse(text);
  } catch {
    document = {};
  }
  const root = asRecord(document);
  const fromProducts = parseProductList(root.products);
  const fromRepos = parseProductList(root.repos);
  const products = fromProducts.length > 0 ? fromProducts : fromRepos;
  const parsedModels = parseModels(root.models);
  return {
    products,
    teamRepos: parseTeamRepos(root.team_repos),
    roleModels: parseRoleModels(root.role_models, parsedModels.roleModels),
    models: parsedModels.models,
  };
}

export function loadProductWorkspace(root: string): ProductWorkspace {
  const file = join(root, "trio.config.yaml");
  if (!existsSync(file)) return parseProductWorkspace("");
  return parseProductWorkspace(readFileSync(file, "utf8"));
}

const BACKEND_REQUEST =
  /\b(?:nestjs|backend|data apis?|apis?|endpoints?|data[- ]models?|controllers?|dtos?|services?)\b|(?:\b(?:GET|POST|PUT|PATCH|DELETE)\s+\/api\b)/i;
const FRONTEND_REQUEST =
  /\b(?:frontend|user interface|ui|pages?|screens?|next\.?js|components?|react|web|search ui)\b/i;
const UI_BUILD = /\b(?:frontend|user interface|ui|pages?|screens?|next\.?js|components?|react|search ui)\b/i;
const BACKEND_BUILD = /\b(?:nestjs|backend|controllers?|dtos?|endpoints?|data[- ]models?)\b/i;
const GENERIC_REPO_TOKEN = /^(?:api|web|ui|app|frontend|backend)$/i;
const CHARTER_LINE =
  /^\s*(resolved workspace charter:|active workspace memory:|-\s*\[(?:ProductCharter|GlossaryTerm|DomainRule)\])/i;

export function requestWithoutCharter(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !CHARTER_LINE.test(line) && !/\bworkspace charter\b/i.test(line))
    .join("\n");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function repoSlug(repo: TargetRepo): string {
  return repo.repo.split("/")[1] ?? repo.repo;
}

function tokenMentioned(request: string, token: string): boolean {
  if (token.trim() === "") return false;
  return new RegExp(`(?<![A-Za-z0-9_/-])${escapeRegExp(token)}(?![A-Za-z0-9_-])`, "i").test(request);
}

function genericRepoMentioned(request: string, token: string): boolean {
  const escaped = escapeRegExp(token);
  return new RegExp(
    `\\b(?:(?:in|into|on|for)\\s+(?:the\\s+)?)?${escaped}\\s+repo(?:sitory)?\\b|\\brepo(?:sitory)?\\s+${escaped}\\b`,
    "i",
  ).test(request);
}

function namedRepos(request: string, repos: readonly TargetRepo[]): TargetRepo[] {
  const hay = request.toLowerCase();
  return repos.filter((repo) => {
    if (hay.includes(repo.repo.toLowerCase())) return true;
    const tokens = [...new Set([repo.name, repoSlug(repo)])];
    return tokens.some((token) => {
      if (GENERIC_REPO_TOKEN.test(token)) return genericRepoMentioned(request, token);
      return tokenMentioned(request, token);
    });
  });
}

function isFrontendRepo(repo: TargetRepo): boolean {
  if (repo.role === "frontend" || repo.stack === "nextjs") return true;
  const slug = repoSlug(repo);
  return /(?:^|-)(?:web|ui|frontend)$/i.test(repo.name) || /(?:^|-)(?:web|ui|frontend)$/i.test(slug);
}

function isBackendRepo(repo: TargetRepo): boolean {
  if (repo.role === "backend" || repo.stack === "nestjs") return true;
  const slug = repoSlug(repo);
  return /(?:^|-)(?:api|backend)$/i.test(repo.name) || /(?:^|-)(?:api|backend)$/i.test(slug);
}

function pickSurface(pool: readonly TargetRepo[], kind: "frontend" | "backend"): TargetRepo[] {
  return pool.filter((repo) => (kind === "frontend" ? isFrontendRepo(repo) : isBackendRepo(repo)));
}

function primaryRepo(pool: readonly TargetRepo[], repos: readonly TargetRepo[]): TargetRepo[] {
  const primary = pool[0] ?? repos[0];
  return primary === undefined ? [...repos] : [primary];
}

export function selectDeliveryRepos(request: string, repos: readonly TargetRepo[]): TargetRepo[] {
  if (repos.length <= 1) return [...repos];
  const text = requestWithoutCharter(request);
  const named = namedRepos(text, repos);
  if (named.length === 1) return named;
  const pool = named.length > 1 ? named : [...repos];
  const uiBuild = UI_BUILD.test(text);
  const backendBuild = BACKEND_BUILD.test(text);
  const frontend = FRONTEND_REQUEST.test(text);
  const backend = BACKEND_REQUEST.test(text);
  if (uiBuild) {
    const picked = pickSurface(pool, "frontend");
    if (picked.length > 0) return picked;
  }
  if (backendBuild && !uiBuild) {
    const picked = pickSurface(pool, "backend");
    if (picked.length > 0) return picked;
  }
  if (frontend && !backend) {
    const picked = pickSurface(pool, "frontend");
    if (picked.length > 0) return picked;
  }
  if (backend && !frontend) {
    const picked = pickSurface(pool, "backend");
    if (picked.length > 0) return picked;
  }
  if (frontend && backend) {
    const picked = pickSurface(pool, "frontend");
    if (picked.length > 0) return picked;
  }
  return [...pool];
}

export function resolvePlanTarget(
  request: string,
  repos: readonly TargetRepo[],
): { readonly repos: TargetRepo[]; readonly targetProductId?: string; readonly targetRepo?: string } {
  const picked = selectDeliveryRepos(request, repos);
  const unique = picked.length === 1 ? picked[0] : primaryRepo(picked, repos)[0];
  return {
    repos: unique === undefined ? picked : [unique],
    ...(unique === undefined ? {} : { targetProductId: unique.name, targetRepo: unique.repo }),
  };
}

export function productsForTeam(workspace: ProductWorkspace, team: string): ProductRepo[] {
  const scoped = workspace.teamRepos[team];
  return workspace.products.filter((product) => {
    if (scoped !== undefined) return scoped.includes(product.name);
    if (product.teams !== undefined) return product.teams.includes(team);
    return true;
  });
}

export function targetReposFromProducts(products: readonly ProductRepo[]): TargetRepo[] {
  return products.map((product) => ({
    name: product.name,
    repo: product.repo,
    defaultBranch: product.defaultBranch,
    role: product.role,
    stack: product.stack,
    ...(product.path === undefined ? {} : { path: product.path }),
    ...(product.deployUrl === undefined ? {} : { deployUrl: product.deployUrl }),
  }));
}

export function dualMonorepoProducts(input: {
  readonly frontendRepo: string;
  readonly backendRepo: string;
  readonly frontendName?: string;
  readonly backendName?: string;
}): ProductRepo[] {
  const frontend = parseProductEntry(
    {
      name: input.frontendName ?? "web",
      repo: input.frontendRepo,
      defaultBranch: "main",
      role: "frontend",
      stack: "nextjs",
      path: "products/web",
    },
    "frontend",
  );
  const backend = parseProductEntry(
    {
      name: input.backendName ?? "api",
      repo: input.backendRepo,
      defaultBranch: "main",
      role: "backend",
      stack: "nestjs",
      path: "products/api",
    },
    "backend",
  );
  if (frontend === undefined || backend === undefined) {
    throw new Error("Fix: frontend and backend repos must be owner/repo.");
  }
  return [frontend, backend];
}

export function productConfigYaml(products: readonly ProductRepo[]): string {
  const lines = ["products:"];
  for (const product of products) {
    lines.push(`  - name: ${product.name}`);
    lines.push(`    repo: ${product.repo}`);
    lines.push(`    defaultBranch: ${product.defaultBranch}`);
    lines.push(`    role: ${product.role}`);
    lines.push(`    stack: ${product.stack}`);
    if (product.path !== undefined) lines.push(`    path: ${product.path}`);
  }
  return `${lines.join("\n")}\n`;
}

export function roleModel(workspace: ProductWorkspace, role: keyof RoleModels): string | undefined {
  return workspace.roleModels[role];
}

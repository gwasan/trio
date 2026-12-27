import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import type { MemoryNode, MemoryNodeType, WorkspaceMemory } from "../../team-store/src/workspace-memory.ts";
import { recordApiContracts } from "./api-contract.ts";
import type { TargetRepo } from "./schema.ts";

const SKIP = new Set([".git", "node_modules", "dist", "test-results", "coverage", ".trio", ".trio-delivery"]);

export type RepoRefreshInput = {
  readonly team: string;
  readonly targetRoot?: string;
  readonly targetRoots?: readonly string[];
  readonly targetRepos: readonly TargetRepo[];
  readonly configuredRepos?: readonly TargetRepo[];
};

function slug(value: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return cleaned === "" ? "item" : cleaned;
}

function walkFiles(root: string, dir: string, found: string[], depth: number): void {
  if (depth > 5 || !existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name) || name.startsWith(".")) continue;
    const path = join(dir, name);
    let info;
    try {
      info = statSync(path);
    } catch {
      continue;
    }
    if (info.isDirectory()) {
      walkFiles(root, path, found, depth + 1);
      continue;
    }
    if (info.isFile()) found.push(path);
  }
}

function extractDesignTokens(body: string): Array<{ name: string; value: string }> {
  const found: Array<{ name: string; value: string }> = [];
  const css = body.matchAll(/--([A-Za-z0-9-_]+)\s*:\s*([^;]+);/g);
  for (const match of css) {
    const name = match[1];
    const value = match[2]?.trim();
    if (name !== undefined && value !== undefined && value !== "") found.push({ name, value });
  }
  try {
    const parsed = JSON.parse(body) as unknown;
    walkTokenJson(parsed, "", found);
  } catch {
  }
  return found;
}

function walkTokenJson(value: unknown, prefix: string, found: Array<{ name: string; value: string }>): void {
  if (typeof value === "string" || typeof value === "number") {
    if (prefix !== "") found.push({ name: prefix, value: String(value) });
    return;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    walkTokenJson(child, prefix === "" ? key : `${prefix}-${key}`, found);
  }
}

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function writeNode(
  memory: WorkspaceMemory,
  input: {
    nodeKey: string;
    type: MemoryNodeType;
    title: string;
    content: string;
    team: string;
    sourceRef: string;
  },
): boolean {
  const before = memory.listNodes({ status: "active", query: input.nodeKey, pageSize: 20 }).items.find((node) => node.nodeKey === input.nodeKey);
  const result = memory.writeFact(input);
  return before === undefined || before.id !== result.node.id;
}

export function refreshRepoMemory(memory: WorkspaceMemory, input: RepoRefreshInput): { readonly written: number } {
  let written = 0;
  const squad = writeNode(memory, {
    nodeKey: `squad:${input.team}`,
    type: "Squad",
    title: input.team,
    content: `Squad ${input.team} owns its configured repositories.`,
    team: input.team,
    sourceRef: `config:${input.team}`,
  });
  if (squad) written += 1;
  const squadNode = memory.listNodes({ status: "active", query: `squad:${input.team}`, pageSize: 5 }).items.find((node) => node.nodeKey === `squad:${input.team}`);

  for (const repo of input.targetRepos) {
    const changed = writeNode(memory, {
      nodeKey: `repo:${slug(repo.name)}`,
      type: "Repository",
      title: repo.name,
      content: `${repo.repo}@${repo.defaultBranch}${repo.deployUrl === undefined ? "" : ` ${repo.deployUrl}`}`,
      team: input.team,
      sourceRef: repo.repo,
    });
    if (changed) written += 1;
    const repoNode = memory.listNodes({ status: "active", query: `repo:${slug(repo.name)}`, pageSize: 5 }).items.find((node) => node.nodeKey === `repo:${slug(repo.name)}`);
    if (squadNode !== undefined && repoNode !== undefined) {
      const owned = memory.listEdges({ relation: "owns" }).some((edge) => edge.fromId === squadNode.id && edge.toId === repoNode.id);
      if (!owned) memory.addEdge({ fromId: squadNode.id, toId: repoNode.id, relation: "owns" });
    }
  }

  const roots = [...new Set([...(input.targetRoots ?? []), ...(input.targetRoot === undefined ? [] : [input.targetRoot])])].filter(
    (root) => existsSync(root),
  );
  for (const root of roots) {
    written += refreshOneRoot(memory, input.team, root);
  }
  reconcileOrphanRepositories(memory, input.configuredRepos ?? input.targetRepos, roots);
  linkWorkspaceMemory(memory);
  return { written };
}

function repoIdentityKeys(repo: TargetRepo): string[] {
  const repoName = repo.repo.split("/").at(-1) ?? repo.repo;
  return [slug(repo.name), slug(repo.repo), slug(repoName)];
}

function repositoryNodeMatches(node: MemoryNode, keys: ReadonlySet<string>): boolean {
  const nodeSlug = node.nodeKey.startsWith("repo:") ? node.nodeKey.slice("repo:".length) : slug(node.title);
  const sourceName = node.sourceRef.split("/").at(-1) ?? node.sourceRef;
  return keys.has(nodeSlug) || keys.has(slug(node.title)) || keys.has(slug(node.sourceRef)) || keys.has(slug(sourceName));
}

function checkoutPackageKeys(roots: readonly string[]): string[] {
  const keys: string[] = [];
  for (const root of roots) {
    const files: string[] = [];
    walkFiles(root, root, files, 0);
    for (const file of files) {
      if (!file.endsWith("package.json")) continue;
      const pkg = readJson(file);
      if (typeof pkg?.name === "string" && pkg.name !== "") keys.push(slug(pkg.name));
    }
  }
  return keys;
}

function packageNodeKnown(node: MemoryNode, keys: ReadonlySet<string>): boolean {
  const name = node.nodeKey.slice("package:".length);
  if (keys.has(name) || keys.has(slug(node.title))) return true;
  for (const key of keys) {
    if (key.split("-").includes(name)) return true;
  }
  return false;
}

function reconcileOrphanRepositories(memory: WorkspaceMemory, repos: readonly TargetRepo[], roots: readonly string[]): void {
  if (repos.length === 0) return;
  const keys = new Set(repos.flatMap((repo) => repoIdentityKeys(repo)));
  const packageKeys = new Set([...keys, ...checkoutPackageKeys(roots)]);
  for (const node of allActiveNodes(memory)) {
    if (node.type !== "Repository") continue;
    if (node.nodeKey.startsWith("repo:")) {
      if (!repositoryNodeMatches(node, keys)) memory.archive(node.id);
      continue;
    }
    if (!node.nodeKey.startsWith("package:")) continue;
    if (packageNodeKnown(node, packageKeys)) continue;
    memory.archive(node.id);
  }
}

function allActiveNodes(memory: WorkspaceMemory) {
  const items: MemoryNode[] = [];
  let page = 1;
  for (;;) {
    const listed = memory.listNodes({ status: "active", page, pageSize: 100 });
    items.push(...listed.items);
    if (listed.items.length === 0 || items.length >= listed.total) break;
    page += 1;
  }
  return items;
}

function ensureEdge(
  memory: WorkspaceMemory,
  fromId: string,
  toId: string,
  relation: "owns" | "depends_on" | "implements" | "constrains" | "supersedes",
): void {
  if (fromId === toId) return;
  const exists = memory.listEdges({ relation }).some((edge) => edge.fromId === fromId && edge.toId === toId);
  if (!exists) memory.addEdge({ fromId, toId, relation });
}

function linkWorkspaceMemory(memory: WorkspaceMemory): void {
  const nodes = allActiveNodes(memory);
  const squads = nodes.filter((node) => node.type === "Squad");
  const repos = nodes.filter((node) => node.type === "Repository" && node.nodeKey.startsWith("repo:"));
  const packages = nodes.filter((node) => node.nodeKey.startsWith("package:"));
  const contracts = nodes.filter((node) => node.type === "ApiContract" || node.type === "ServiceContract");
  const charters = nodes.filter((node) => node.type === "ProductCharter");
  const rules = nodes.filter((node) => node.type === "DomainRule");
  const glossary = nodes.filter((node) => node.nodeKey.startsWith("glossary:"));
  const tokens = nodes.filter((node) => node.nodeKey.startsWith("token:"));
  const decisions = nodes.filter((node) => node.type === "Decision");
  const architecture = charters.find((node) => node.nodeKey === "charter:architecture") ?? charters[0];
  const product = charters.find((node) => node.nodeKey === "charter:product-name") ?? charters[0];

  for (const squad of squads) {
    for (const repo of repos.filter((node) => node.team === squad.team)) {
      ensureEdge(memory, squad.id, repo.id, "owns");
    }
    for (const decision of decisions.filter((node) => node.team === squad.team)) {
      ensureEdge(memory, squad.id, decision.id, "owns");
    }
  }
  for (const repo of repos) {
    for (const pkg of packages.filter((node) => node.team === repo.team)) {
      ensureEdge(memory, repo.id, pkg.id, "owns");
    }
    for (const contract of contracts.filter((node) => node.team === repo.team)) {
      ensureEdge(memory, repo.id, contract.id, "implements");
    }
    for (const token of tokens.filter((node) => node.team === repo.team)) {
      ensureEdge(memory, repo.id, token.id, "owns");
    }
  }
  if (architecture !== undefined) {
    for (const rule of rules) ensureEdge(memory, architecture.id, rule.id, "constrains");
  }
  if (product !== undefined) {
    for (const term of glossary) ensureEdge(memory, product.id, term.id, "constrains");
  }
}

export function checkoutAllowsContractWrites(root: string): boolean {
  if (!existsSync(join(root, ".git"))) return true;
  const status = spawnSync("git", ["-C", root, "status", "--porcelain"], { encoding: "utf8", timeout: 10_000 });
  if (status.status !== 0) return true;
  return (status.stdout ?? "").trim() === "";
}

function refreshOneRoot(memory: WorkspaceMemory, team: string, targetRoot: string): number {
  let written = 0;
  const publishContracts = checkoutAllowsContractWrites(targetRoot);
  const files: string[] = [];
  walkFiles(targetRoot, targetRoot, files, 0);
  const rootPkg = readJson(join(targetRoot, "package.json"));
  const packageNames = new Set<string>();
  if (typeof rootPkg?.name === "string" && rootPkg.name !== "") packageNames.add(rootPkg.name);
  const workspaces = rootPkg?.workspaces;
  const workspaceGlobs = Array.isArray(workspaces)
    ? workspaces.filter((item): item is string => typeof item === "string")
    : typeof workspaces === "object" && workspaces !== null && Array.isArray((workspaces as { packages?: unknown }).packages)
      ? ((workspaces as { packages: unknown[] }).packages.filter((item): item is string => typeof item === "string"))
      : [];
  for (const pattern of workspaceGlobs) {
    const base = pattern.replace(/\/\*$/, "").replace(/\*$/, "");
    const dir = join(targetRoot, base);
    if (!existsSync(dir)) continue;
    if (pattern.includes("*") && existsSync(dir) && statSync(dir).isDirectory()) {
      for (const name of readdirSync(dir)) {
        const pkg = readJson(join(dir, name, "package.json"));
        if (typeof pkg?.name === "string") packageNames.add(pkg.name);
      }
    } else {
      const pkg = readJson(join(dir, "package.json"));
      if (typeof pkg?.name === "string") packageNames.add(pkg.name);
    }
  }
  for (const file of files) {
    if (!file.endsWith("package.json")) continue;
    const pkg = readJson(file);
    if (typeof pkg?.name === "string" && pkg.name !== "") packageNames.add(pkg.name);
  }
  if (publishContracts) {
    for (const name of [...packageNames].sort()) {
      const changed = writeNode(memory, {
        nodeKey: `package:${slug(name)}`,
        type: "Repository",
        title: name,
        content: `Package ${name}`,
        team,
        sourceRef: `package:${name}`,
      });
      if (changed) written += 1;
    }
  }

  for (const file of files) {
    const rel = relative(targetRoot, file).replaceAll("\\", "/");
    const lower = rel.toLowerCase();
    if (
      publishContracts &&
      (lower.includes("/routes/") || /(^|\/)route[s]?[-_.]/.test(lower) || lower.endsWith("routes.ts") || lower.endsWith("routes.js"))
    ) {
      let body = "";
      try {
        body = readFileSync(file, "utf8").slice(0, 400);
      } catch {
        body = rel;
      }
      const changed = writeNode(memory, {
        nodeKey: `route:${slug(rel)}`,
        type: "ServiceContract",
        title: rel,
        content: body.trim() === "" ? rel : body.trim(),
        team,
        sourceRef: rel,
      });
      if (changed) written += 1;
    }
    if (
      lower.endsWith("tokens.css") ||
      lower.endsWith("design-tokens.json") ||
      lower.includes("design-tokens") ||
      /(^|\/)tokens\.(css|json|ts|js)$/.test(lower)
    ) {
      let body = "";
      try {
        body = readFileSync(file, "utf8");
      } catch {
        body = rel;
      }
      const tokens = extractDesignTokens(body);
      if (tokens.length === 0) {
        const changed = writeNode(memory, {
          nodeKey: `token:${slug(rel)}`,
          type: "GlossaryTerm",
          title: rel,
          content: body.trim() === "" ? rel : body.trim().slice(0, 400),
          team,
          sourceRef: rel,
        });
        if (changed) written += 1;
      }
      for (const token of tokens) {
        const changed = writeNode(memory, {
          nodeKey: `token:${slug(token.name)}`,
          type: "GlossaryTerm",
          title: token.name,
          content: token.value,
          team,
          sourceRef: rel,
        });
        if (changed) written += 1;
      }
    }
    if (
      publishContracts &&
      (lower.endsWith(".schema.json") || lower.includes("/schemas/") || lower.endsWith("schema.ts") || lower.endsWith("schema.json"))
    ) {
      let body = "";
      try {
        body = readFileSync(file, "utf8").slice(0, 400);
      } catch {
        body = rel;
      }
      const changed = writeNode(memory, {
        nodeKey: `schema:${slug(rel)}`,
        type: "ServiceContract",
        title: rel,
        content: body.trim() === "" ? rel : body.trim(),
        team,
        sourceRef: rel,
      });
      if (changed) written += 1;
    }
  }

  if (publishContracts) written += recordApiContracts(memory, { root: targetRoot, team }).written;
  return written;
}

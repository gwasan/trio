import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import type { MemoryNodeType, WorkspaceMemory } from "../../team-store/src/workspace-memory.ts";
import { recordApiContracts } from "./api-contract.ts";
import type { TargetRepo } from "./schema.ts";

const SKIP = new Set([".git", "node_modules", "dist", "test-results", "coverage", ".trio", ".trio-delivery"]);

export type RepoRefreshInput = {
  readonly team: string;
  readonly targetRoot?: string;
  readonly targetRoots?: readonly string[];
  readonly targetRepos: readonly TargetRepo[];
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
  if (roots.length === 0) return { written };

  for (const root of roots) {
    written += refreshOneRoot(memory, input.team, root);
  }
  return { written };
}

function refreshOneRoot(memory: WorkspaceMemory, team: string, targetRoot: string): number {
  let written = 0;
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

  for (const file of files) {
    const rel = relative(targetRoot, file).replaceAll("\\", "/");
    const lower = rel.toLowerCase();
    if (lower.includes("/routes/") || /(^|\/)route[s]?[-_.]/.test(lower) || lower.endsWith("routes.ts") || lower.endsWith("routes.js")) {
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
    if (lower.endsWith(".schema.json") || lower.includes("/schemas/") || lower.endsWith("schema.ts") || lower.endsWith("schema.json")) {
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

  written += recordApiContracts(memory, { root: targetRoot, team }).written;
  return written;
}

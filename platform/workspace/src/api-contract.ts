import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { parse } from "yaml";

import type { WorkspaceMemory } from "../../team-store/src/workspace-memory.ts";

const SKIP = new Set([".git", "node_modules", "dist", "test-results", "coverage", ".next", ".trio", ".trio-delivery"]);

export type ApiContract = {
  readonly nodeKey: string;
  readonly title: string;
  readonly content: string;
  readonly sourceRef: string;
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

function walkFiles(dir: string, found: string[], depth: number): void {
  if (depth > 6 || !existsSync(dir)) return;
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
      walkFiles(path, found, depth + 1);
      continue;
    }
    if (info.isFile()) found.push(path);
  }
}

function joinPath(prefix: string, path: string): string {
  const left = prefix.replace(/\/+$/, "");
  const right = path.replace(/^\/+/, "");
  if (left === "" && right === "") return "/";
  if (left === "") return `/${right}`;
  if (right === "") return left.startsWith("/") ? left : `/${left}`;
  return `${left.startsWith("/") ? left : `/${left}`}/${right}`;
}

function controllerPrefix(text: string): string {
  const match = /@Controller\(\s*(?:['"]([^'"]*)['"])?\s*\)/.exec(text);
  return match?.[1] ?? "";
}

function methodRoutes(text: string): Array<{ method: string; path: string }> {
  const found: Array<{ method: string; path: string }> = [];
  const prefix = controllerPrefix(text);
  for (const match of text.matchAll(/@(Get|Post|Put|Patch|Delete)\(\s*(?:['"]([^'"]*)['"])?\s*\)/g)) {
    const method = (match[1] ?? "Get").toUpperCase();
    found.push({ method, path: joinPath(prefix, match[2] ?? "") });
  }
  return found;
}

function dtoFields(text: string): string[] {
  const fields: string[] = [];
  for (const match of text.matchAll(/^\s*(?:readonly\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*[!?]?:/gm)) {
    const name = match[1];
    if (name !== undefined && name !== "constructor") fields.push(name);
  }
  return [...new Set(fields)];
}

function openApiDoc(text: string): { paths?: Record<string, Record<string, unknown>> } | undefined {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as { paths?: Record<string, Record<string, unknown>> };
    }
  } catch {
  }
  try {
    const parsed = parse(text) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as { paths?: Record<string, Record<string, unknown>> };
    }
  } catch {
  }
  return undefined;
}

function openApiContracts(file: string, text: string): ApiContract[] {
  const doc = openApiDoc(text);
  if (doc === undefined) return [];
  const paths = doc.paths ?? {};
  const contracts: ApiContract[] = [];
  for (const [path, methods] of Object.entries(paths)) {
    if (methods === null || typeof methods !== "object") continue;
    for (const method of Object.keys(methods)) {
      if (!/^(get|post|put|patch|delete)$/i.test(method)) continue;
      const upper = method.toUpperCase();
      contracts.push({
        nodeKey: `api:${slug(upper)}:${slug(path)}`,
        title: `${upper} ${path}`,
        content: JSON.stringify({ method: upper, path, source: "openapi", body: text.slice(0, 400) }),
        sourceRef: file,
      });
    }
  }
  return contracts;
}

export function extractApiContracts(root: string): ApiContract[] {
  const files: string[] = [];
  walkFiles(root, files, 0);
  const contracts = new Map<string, ApiContract>();
  for (const file of files.sort()) {
    const rel = relative(root, file).replaceAll("\\", "/");
    let text = "";
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (/(?:openapi|swagger)\.(json|ya?ml)$/i.test(rel)) {
      for (const contract of openApiContracts(rel, text)) contracts.set(contract.nodeKey, contract);
    }
    if (/\.dto\.ts$/i.test(rel) || /\/dto\//i.test(rel)) {
      const fields = dtoFields(text);
      const name = rel.split("/").at(-1) ?? rel;
      contracts.set(`api:dto:${slug(name)}`, {
        nodeKey: `api:dto:${slug(name)}`,
        title: name,
        content: JSON.stringify({ dto: name, fields, body: text.slice(0, 400) }),
        sourceRef: rel,
      });
    }
    if (/controller\.ts$/i.test(rel) || /@Controller\(/.test(text)) {
      for (const route of methodRoutes(text)) {
        const nodeKey = `api:${slug(route.method)}:${slug(route.path)}`;
        contracts.set(nodeKey, {
          nodeKey,
          title: `${route.method} ${route.path}`,
          content: JSON.stringify({ method: route.method, path: route.path, source: rel, body: text.slice(0, 400) }),
          sourceRef: rel,
        });
      }
    }
  }
  return [...contracts.values()].sort((left, right) => left.nodeKey.localeCompare(right.nodeKey));
}

export function recordApiContracts(
  memory: WorkspaceMemory,
  input: { readonly root: string; readonly team: string },
): { readonly written: number; readonly contracts: readonly ApiContract[] } {
  const contracts = extractApiContracts(input.root);
  let written = 0;
  for (const contract of contracts) {
    const before = memory
      .listNodes({ status: "active", query: contract.nodeKey, pageSize: 20 })
      .items.find((node) => node.nodeKey === contract.nodeKey);
    const result = memory.writeFact({
      nodeKey: contract.nodeKey,
      type: "ApiContract",
      title: contract.title,
      content: contract.content,
      team: input.team,
      sourceRef: contract.sourceRef,
    });
    if (before === undefined || before.id !== result.node.id) written += 1;
  }
  return { written, contracts };
}

export function activeApiContracts(memory: WorkspaceMemory): ReturnType<WorkspaceMemory["listNodes"]>["items"] {
  return memory.listNodes({ status: "active", type: "ApiContract", page: 1, pageSize: 100 }).items;
}

export function apiContractPrompt(memory: WorkspaceMemory): string {
  const contracts = activeApiContracts(memory);
  if (contracts.length === 0) return "Active ApiContract nodes: none";
  return ["Active ApiContract nodes:", ...contracts.map((node) => `- ${node.title}: ${node.content}`)].join("\n");
}

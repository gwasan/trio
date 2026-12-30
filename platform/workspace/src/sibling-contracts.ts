import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";

import { parse } from "yaml";

import { backendCodeRoutes, backendContract, compareCalls, extractFrontendCalls as extractCalls, type Call, type Route } from "./contract-analysis.ts";

export const SIBLING_CONTRACT_FILE = ".trio/sibling-contracts.json";

const SKIP = new Set([".git", "node_modules", "dist", "coverage", "test-results", ".next", ".trio", ".trio-delivery", "scripts"]);

export type ProductSide = "backend" | "frontend" | "unknown";


export type SiblingContracts = {
  readonly backends: readonly { readonly name: string; readonly openapi: unknown; readonly routes?: readonly Route[] }[];
  readonly frontends: readonly { readonly name: string; readonly calls: readonly Call[] }[];
};

export type SiblingRoot = {
  readonly name: string;
  readonly root: string;
};

function walk(dir: string, root: string, found: string[], depth: number): void {
  if (depth > 8 || !existsSync(dir)) return;
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (SKIP.has(name)) continue;
    const path = join(dir, name);
    let info;
    try {
      info = statSync(path);
    } catch {
      continue;
    }
    if (info.isDirectory()) walk(path, root, found, depth + 1);
    else if (info.isFile()) found.push(relative(root, path).replaceAll("\\", "/"));
  }
}

function filesOf(root: string): string[] {
  const found: string[] = [];
  walk(root, root, found, 0);
  return found.sort();
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

export function readOpenApi(root: string): unknown {
  for (const name of ["packages/api-contract/openapi.json", "packages/api-contract/openapi.yaml", "packages/api-contract/openapi.yml", "openapi.json", "openapi.yaml", "openapi.yml"]) {
    const path = join(root, name);
    if (!existsSync(path)) continue;
    const text = readText(path);
    try {
      return name.endsWith(".json") ? JSON.parse(text) : parse(text);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function productSide(root: string): ProductSide {
  if (readOpenApi(root) !== undefined) return "backend";
  const files = filesOf(root);
  if (files.some((file) => /(?:^|\/)[^/]*controller\.ts$/.test(file))) return "backend";
  if (files.some((file) => /^(?:apps\/[^/]+\/)?(?:app|src\/app|pages|src\/pages)\//.test(file) || /^(?:apps\/[^/]+\/)?next\.config\./.test(file))) return "frontend";
  if (extractFrontendCalls(root).length > 0) return "frontend";
  return "unknown";
}

export function extractFrontendCalls(root: string): Call[] {
  return extractCalls(root);
}

function isRepoDir(path: string): boolean {
  try {
    return statSync(path).isDirectory() && existsSync(join(path, "package.json"));
  } catch {
    return false;
  }
}

function safeNames(dir: string): string[] {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir).filter((name) => !name.startsWith("."));
  } catch {
    return [];
  }
}

export function discoverSiblingRoots(checkout: string, dataDir?: string): SiblingRoot[] {
  const found = new Map<string, SiblingRoot>();
  const add = (root: string): void => {
    if (root === checkout || !isRepoDir(root)) return;
    found.set(root, { name: basename(root).replace("__", "/"), root });
  };
  const parent = dirname(checkout);
  if (parent !== checkout && ["products", "checkout"].includes(basename(parent))) {
    for (const name of safeNames(parent)) add(join(parent, name));
  }
  if (dataDir !== undefined && dataDir !== "") {
    const teams = join(dataDir, "teams");
    for (const team of safeNames(teams)) {
      const checkouts = join(teams, team, "checkout");
      for (const name of safeNames(checkouts)) add(join(checkouts, name));
    }
  }
  return [...found.values()].sort((left, right) => left.name.localeCompare(right.name));
}

export function readSiblingContractFile(checkout: string): SiblingContracts | undefined {
  const path = join(checkout, SIBLING_CONTRACT_FILE);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { backends?: SiblingContracts["backends"]; frontends?: SiblingContracts["frontends"] };
    return {
      backends: Array.isArray(parsed.backends) ? parsed.backends : [],
      frontends: Array.isArray(parsed.frontends) ? parsed.frontends : [],
    };
  } catch {
    return undefined;
  }
}

export function collectSiblingContracts(checkout: string, siblings: readonly SiblingRoot[]): SiblingContracts {
  const own = productSide(checkout);
  const backends: { name: string; openapi: unknown; routes?: readonly Route[] }[] = [];
  const frontends: { name: string; calls: readonly Call[] }[] = [];
  for (const sibling of siblings) {
    if (sibling.root === checkout) continue;
    const side = productSide(sibling.root);
    if (side === "backend" && own !== "backend") {
      const openapi = readOpenApi(sibling.root);
      const routes = backendContract(openapi, backendCodeRoutes(sibling.root));
      if (openapi !== undefined || routes.length > 0) backends.push({ name: sibling.name, openapi: openapi ?? { paths: {} }, routes });
    }
    if (side === "frontend" && own !== "frontend") {
      frontends.push({ name: sibling.name, calls: extractFrontendCalls(sibling.root) });
    }
  }
  const previous = readSiblingContractFile(checkout);
  if (backends.length === 0 && own !== "backend" && previous !== undefined) backends.push(...previous.backends);
  if (frontends.length === 0 && own !== "frontend" && previous !== undefined) frontends.push(...previous.frontends);
  return { backends, frontends };
}

export function writeSiblingContracts(checkout: string, contracts: SiblingContracts): boolean {
  if (contracts.backends.length === 0 && contracts.frontends.length === 0) return false;
  if (!existsSync(checkout) || !statSync(checkout).isDirectory()) return false;
  const path = join(checkout, SIBLING_CONTRACT_FILE);
  mkdirSync(dirname(path), { recursive: true });
  const next = JSON.stringify(contracts, null, 2) + "\n";
  if (existsSync(path) && readFileSync(path, "utf8") === next) return true;
  writeFileSync(path, next);
  return true;
}

export function siblingContractPrompt(checkout: string, contracts: SiblingContracts): string {
  const own = productSide(checkout);
  const lines: string[] = [];
  if (contracts.backends.length > 0) {
    lines.push("Read-only sibling backend contract. Match these paths, methods, request fields and response fields exactly. Do not write to the sibling repository.");
    for (const backend of contracts.backends) {
      lines.push("Backend " + backend.name + " openapi.json:");
      lines.push(JSON.stringify(backend.openapi, null, 2).slice(0, 12000));
    }
  }
  if (contracts.frontends.length > 0) {
    lines.push("Read-only sibling frontend API usage. Keep the backend contract compatible with these calls, request fields and response fields. Do not write to the sibling repository.");
    for (const frontend of contracts.frontends) {
      lines.push("Frontend " + frontend.name + " calls:");
      lines.push(JSON.stringify(frontend.calls, null, 2).slice(0, 12000));
    }
  }
  if (lines.length === 0) return "";
  return ["This repository is the " + own + " product.", ...lines].join("\n");
}

export function prepareSiblingContracts(checkout: string, dataDir?: string): string {
  const contracts = collectSiblingContracts(checkout, discoverSiblingRoots(checkout, dataDir));
  writeSiblingContracts(checkout, contracts);
  return siblingContractPrompt(checkout, contracts);
}

function gitLines(root: string, args: readonly string[]): string[] {
  const ran = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  if (ran.status !== 0) return [];
  return String(ran.stdout ?? "")
    .split("\n")
    .map((line) => line.trim().replaceAll("\\", "/"))
    .filter((line) => line !== "");
}

const TRIO_IGNORE_LINES = new Set(["node_modules", "node_modules/", "/node_modules", ".next/", "/.next/", "*.tsbuildinfo"]);

function gitText(root: string, args: readonly string[]): string | undefined {
  const ran = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  return ran.status === 0 ? String(ran.stdout ?? "") : undefined;
}

function trioOnlyGitignoreChange(root: string): boolean {
  const current = existsSync(join(root, ".gitignore")) ? readFileSync(join(root, ".gitignore"), "utf8") : "";
  let before = "";
  const named = String(process.env.GITHUB_BASE_REF ?? "").trim();
  const candidates = [...(named === "" ? [] : ["origin/" + named, named]), "origin/main", "main", "HEAD~1", "HEAD"];
  for (const candidate of candidates) {
    const shown = gitText(root, ["show", candidate + ":.gitignore"]);
    if (shown !== undefined) {
      before = shown;
      break;
    }
  }
  const beforeLines = new Set(before.split("\\n").map((line) => line.trim()));
  const currentLines = new Set(current.split("\\n").map((line) => line.trim()));
  for (const line of beforeLines) if (line !== "" && !currentLines.has(line)) return false;
  for (const line of currentLines) {
    if (line === "" || beforeLines.has(line)) continue;
    if (!TRIO_IGNORE_LINES.has(line)) return false;
  }
  return true;
}

export function isDeliveryMetadataPath(rel: string, root?: string): boolean {
  if (rel === ".trio" || rel.startsWith(".trio/") || rel === ".trio-delivery" || rel.startsWith(".trio-delivery/")) return true;
  if (rel === ".gitignore" && root !== undefined) return trioOnlyGitignoreChange(root);
  return false;
}

export function deliveryChangedPaths(root: string): string[] | undefined {
  const inside = spawnSync("git", ["-C", root, "rev-parse", "--is-inside-work-tree"], { encoding: "utf8" });
  if (inside.status !== 0 || String(inside.stdout).trim() !== "true") return undefined;
  const head = spawnSync("git", ["-C", root, "rev-parse", "--verify", "HEAD"], { encoding: "utf8" });
  if (head.status !== 0) return undefined;
  const changed = new Set<string>();
  for (const args of [
    ["diff", "--name-only", "HEAD"],
    ["diff", "--name-only", "--cached"],
    ["ls-files", "--others", "--exclude-standard"],
  ]) {
    for (const rel of gitLines(root, args)) changed.add(rel);
  }
  const headSha = String(head.stdout).trim();
  let compared = false;
  const named = String(process.env.GITHUB_BASE_REF ?? "").trim();
  const candidates = [...(named === "" ? [] : ["origin/" + named, named]), "origin/main", "main"];
  for (const candidate of candidates) {
    const base = spawnSync("git", ["-C", root, "rev-parse", "--verify", "--quiet", candidate], { encoding: "utf8" });
    if (base.status !== 0) continue;
    const merge = spawnSync("git", ["-C", root, "merge-base", candidate, "HEAD"], { encoding: "utf8" });
    if (merge.status !== 0) continue;
    const mergeBase = String(merge.stdout).trim();
    if (mergeBase !== "" && mergeBase !== headSha) {
      for (const rel of gitLines(root, ["diff", "--name-only", mergeBase + "..HEAD"])) changed.add(rel);
      compared = true;
    }
    break;
  }
  if (!compared && changed.size === 0) {
    const branch = String(spawnSync("git", ["-C", root, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).stdout).trim();
    if (branch !== "main" && branch !== "master") {
      for (const rel of gitLines(root, ["diff", "--name-only", "HEAD~1..HEAD"])) changed.add(rel);
    } else {
      return undefined;
    }
  }
  return [...changed].sort();
}

export const NO_CHANGE_MESSAGE =
  "Fix: the builder produced no change. The delivery diff contains only .trio-delivery/ or .trio/ metadata and no product code or test changes. Implement the requested change in product code and tests before delivering.";

export function emptyDeliveryProblems(root: string): string[] {
  const changed = deliveryChangedPaths(root);
  if (changed === undefined) return [];
  if (changed.some((rel) => !isDeliveryMetadataPath(rel, root))) return [];
  return [NO_CHANGE_MESSAGE];
}

export function contractMismatchProblems(contracts: SiblingContracts, ownOpenApi: unknown, ownCalls: readonly Call[], ownRoot?: string): string[] {
  const problems: string[] = [];
  for (const backend of contracts.backends) {
    const routes = backend.routes ?? backendContract(backend.openapi, []);
    problems.push(...compareCalls(backend.name, routes, "this frontend", ownCalls));
  }
  if (contracts.frontends.length > 0) {
    const routes = backendContract(ownOpenApi, ownRoot === undefined ? [] : backendCodeRoutes(ownRoot));
    for (const frontend of contracts.frontends) problems.push(...compareCalls("this backend", routes, frontend.name, frontend.calls));
  }
  return [...new Set(problems)];
}

export function siblingContractProblems(root: string): string[] {
  const contracts = readSiblingContractFile(root);
  if (contracts === undefined) return [];
  return contractMismatchProblems(contracts, readOpenApi(root), extractFrontendCalls(root), root);
}

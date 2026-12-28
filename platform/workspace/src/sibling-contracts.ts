import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";

import { parse } from "yaml";

export const SIBLING_CONTRACT_FILE = ".trio/sibling-contracts.json";

const SKIP = new Set([".git", "node_modules", "dist", "coverage", "test-results", ".next", ".trio", ".trio-delivery", "scripts"]);

export type ProductSide = "backend" | "frontend" | "unknown";

export type FrontendCall = {
  readonly method: string;
  readonly path: string;
  readonly requestFields: readonly string[];
  readonly responseFields: readonly string[];
  readonly responseShape: "array" | "object" | "unknown";
  readonly file: string;
};

export type SiblingContracts = {
  readonly backends: readonly { readonly name: string; readonly openapi: unknown }[];
  readonly frontends: readonly { readonly name: string; readonly calls: readonly FrontendCall[] }[];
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
  for (const name of ["openapi.json", "openapi.yaml", "openapi.yml"]) {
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
  if (files.some((file) => /^(?:app|src\/app|pages|src\/pages)\//.test(file) || /^next\.config\./.test(file))) return "frontend";
  if (extractFrontendCalls(root).length > 0) return "frontend";
  return "unknown";
}

function normalizePath(raw: string): string {
  let path = raw.trim();
  path = path.replace(/^[a-z]+:\/\/[^/]+/i, "");
  path = path.replace(/\$\{[^}]*\}/g, "");
  path = path.replace(/[?#].*$/, "");
  if (!path.startsWith("/")) path = "/" + path;
  path = path.replace(/\/{2,}/g, "/");
  if (path.length > 1) path = path.replace(/\/+$/, "");
  return path;
}

function balanced(text: string, open: number, openChar: string, closeChar: string): string {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  return text.slice(open);
}

function splitTopLevel(args: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  let quote = "";
  for (let i = 0; i < args.length; i += 1) {
    const ch = args[i] ?? "";
    if (quote !== "") {
      current += ch;
      if (ch === quote && args[i - 1] !== "\\") quote = "";
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "\`") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(" || ch === "{" || ch === "[") depth += 1;
    if (ch === ")" || ch === "}" || ch === "]") depth -= 1;
    if (ch === "," && depth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim() !== "") parts.push(current);
  return parts;
}

function objectKeys(literal: string): string[] {
  const inner = literal.slice(1, -1);
  const keys: string[] = [];
  for (const part of splitTopLevel(inner)) {
    const match = /^\s*(?:["']([^"']+)["']|([A-Za-z_$][\w$]*))\s*(?::|$)/.exec(part);
    const key = match?.[1] ?? match?.[2];
    if (key !== undefined && key !== "") keys.push(key);
  }
  return [...new Set(keys)];
}

function urlFromArgument(arg: string): string | undefined {
  const parts = [...arg.matchAll(/(["'\`])((?:\\.|(?!\1)[^\\])*)\1/g)].map((match) => match[2] ?? "");
  if (parts.length === 0) return undefined;
  const joined = parts.join("");
  const literalPath = /(?:^|[}\s])(\/[A-Za-z0-9_\-./:$]*)/.exec(joined)?.[1];
  if (literalPath !== undefined) return normalizePath(literalPath);
  if (joined.startsWith("/")) return normalizePath(joined);
  return undefined;
}

function enclosingFunction(text: string, index: number): string {
  const before = text.slice(0, index);
  const starts = [...before.matchAll(/(?:export\s+)?(?:async\s+)?function\s+[\w$]+\s*\(|(?:const|let)\s+[\w$]+\s*=\s*(?:async\s*)?\(/g)];
  const last = starts.at(-1);
  const start = last?.index ?? Math.max(0, index - 1500);
  const rest = text.slice(index);
  const next = /\n(?:export\s+)?(?:async\s+)?function\s+[\w$]+\s*\(|\n(?:export\s+)?(?:const|let)\s+[\w$]+\s*=\s*(?:async\s*)?\(/.exec(rest);
  const end = next === null ? text.length : index + next.index;
  return text.slice(start, end);
}

function destructuredKeys(list: string): string[] {
  return list
    .split(",")
    .map((part) => part.trim().split(":")[0]?.trim() ?? "")
    .filter((key) => /^[A-Za-z_$][\w$]*$/.test(key));
}

function responseReads(scope: string, responseVar: string): { fields: string[]; shape: "array" | "object" | "unknown" } {
  const fields = new Set<string>();
  let shape: "array" | "object" | "unknown" = "unknown";
  const escaped = responseVar.replace(/\$/g, "\\$");
  const jsonVars = new Set<string>();
  for (const match of scope.matchAll(new RegExp("(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*\\(?\\s*(?:await\\s+)?" + escaped + "\\.json\\(\\)", "g"))) {
    if (match[1] !== undefined) jsonVars.add(match[1]);
  }
  for (const match of scope.matchAll(new RegExp("(?:const|let|var)\\s+\\{([^}]*)\\}\\s*=\\s*\\(?\\s*(?:await\\s+)?" + escaped + "\\.json\\(\\)", "g"))) {
    for (const key of destructuredKeys(match[1] ?? "")) fields.add(key);
    shape = "object";
  }
  if (new RegExp("(?:const|let|var)\\s+\\[[^\\]]*\\]\\s*=\\s*\\(?\\s*(?:await\\s+)?" + escaped + "\\.json\\(\\)").test(scope)) shape = "array";
  for (const match of scope.matchAll(new RegExp("\\(\\s*await\\s+" + escaped + "\\.json\\(\\)\\s*\\)\\s*\\.([A-Za-z_$][\\w$]*)", "g"))) {
    if (match[1] !== undefined) fields.add(match[1]);
  }
  const arrayMethods = new Set(["map", "filter", "forEach", "find", "some", "slice", "flatMap"]);
  for (const variable of jsonVars) {
    const v = variable.replace(/\$/g, "\\$");
    for (const match of scope.matchAll(new RegExp("\\b" + v + "\\s*\\.([A-Za-z_$][\\w$]*)", "g"))) {
      const field = match[1] ?? "";
      if (arrayMethods.has(field)) {
        shape = "array";
        continue;
      }
      if (field === "length") continue;
      if (field !== "") fields.add(field);
    }
    if (new RegExp("\\b" + v + "\\s*\\[\\s*\\d").test(scope)) shape = "array";
    for (const match of scope.matchAll(new RegExp("(?:const|let|var)\\s+\\{([^}]*)\\}\\s*=\\s*" + v + "\\b", "g"))) {
      for (const key of destructuredKeys(match[1] ?? "")) fields.add(key);
      if (shape === "unknown") shape = "object";
    }
    if (fields.size > 0 && shape === "unknown") shape = "object";
  }
  return { fields: [...fields].sort(), shape };
}

export function extractFrontendCalls(root: string): FrontendCall[] {
  const calls: FrontendCall[] = [];
  for (const rel of filesOf(root)) {
    if (!/\.(?:ts|tsx|js|jsx|mjs)$/i.test(rel)) continue;
    if (/(?:^|\/)tests?\//.test(rel) || /\.(?:test|spec)\./.test(rel)) continue;
    const text = readText(join(root, rel));
    if (!/\bfetch\s*\(/.test(text)) continue;
    for (const match of text.matchAll(/(?:(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*)?await\s+fetch\s*\(/g)) {
      const open = (match.index ?? 0) + match[0].length - 1;
      const args = balanced(text, open, "(", ")");
      const comma = splitTopLevel(args.slice(1, -1));
      const url = urlFromArgument(comma[0] ?? "");
      if (url === undefined) continue;
      const options = comma.slice(1).join(",");
      const method = (/method\s*:\s*["'\`]([A-Za-z]+)["'\`]/.exec(options)?.[1] ?? "GET").toUpperCase();
      const requestFields: string[] = [];
      const stringify = /JSON\.stringify\(\s*\{/.exec(options);
      if (stringify !== null) {
        const start = options.indexOf("{", stringify.index);
        requestFields.push(...objectKeys(balanced(options, start, "{", "}")));
      } else {
        const bodyVar = /body\s*:\s*JSON\.stringify\(\s*([A-Za-z_$][\w$]*)\s*\)/.exec(options)?.[1];
        if (bodyVar !== undefined) {
          const scope = enclosingFunction(text, match.index ?? 0);
          const literal = new RegExp("(?:const|let|var)\\s+" + bodyVar.replace(/\$/g, "\\$") + "\\s*=\\s*\\{").exec(scope);
          if (literal !== null) requestFields.push(...objectKeys(balanced(scope, scope.indexOf("{", literal.index), "{", "}")));
        }
      }
      const responseVar = match[1] ?? "";
      const reads = responseVar === "" ? { fields: [] as string[], shape: "unknown" as const } : responseReads(enclosingFunction(text, match.index ?? 0), responseVar);
      calls.push({
        method,
        path: url,
        requestFields: [...new Set(requestFields)].sort(),
        responseFields: reads.fields,
        responseShape: reads.shape,
        file: rel,
      });
    }
  }
  return calls;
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
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<SiblingContracts>;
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
  const backends: { name: string; openapi: unknown }[] = [];
  const frontends: { name: string; calls: readonly FrontendCall[] }[] = [];
  for (const sibling of siblings) {
    if (sibling.root === checkout) continue;
    const side = productSide(sibling.root);
    if (side === "backend" && own !== "backend") {
      const openapi = readOpenApi(sibling.root);
      if (openapi !== undefined) backends.push({ name: sibling.name, openapi });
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

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function resolveSchema(doc: Record<string, unknown>, schema: unknown, depth = 0): Record<string, unknown> | undefined {
  const node = asRecord(schema);
  if (node === undefined || depth > 8) return node;
  if (typeof node.$ref === "string" && node.$ref.startsWith("#/")) {
    let target: unknown = doc;
    for (const part of node.$ref.slice(2).split("/")) target = asRecord(target)?.[part.replaceAll("~1", "/").replaceAll("~0", "~")];
    return resolveSchema(doc, target, depth + 1);
  }
  if (Array.isArray(node.allOf)) {
    const merged: Record<string, unknown> = { ...node, properties: { ...(asRecord(node.properties) ?? {}) } };
    for (const part of node.allOf) {
      const resolved = resolveSchema(doc, part, depth + 1);
      if (resolved === undefined) continue;
      Object.assign(merged.properties as Record<string, unknown>, asRecord(resolved.properties) ?? {});
      if (merged.type === undefined && resolved.type !== undefined) merged.type = resolved.type;
      if (merged.items === undefined && resolved.items !== undefined) merged.items = resolved.items;
    }
    return merged;
  }
  return node;
}

function jsonSchemaOf(container: unknown, doc: Record<string, unknown>): Record<string, unknown> | undefined {
  const content = asRecord(asRecord(container)?.content);
  if (content === undefined) return undefined;
  for (const [type, media] of Object.entries(content)) {
    if (!/json/i.test(type)) continue;
    return resolveSchema(doc, asRecord(media)?.schema);
  }
  return undefined;
}

function successResponse(operation: Record<string, unknown>, doc: Record<string, unknown>): Record<string, unknown> | undefined {
  const responses = asRecord(operation.responses);
  if (responses === undefined) return undefined;
  const codes = Object.keys(responses).sort();
  const code = codes.find((item) => /^2\d\d$/.test(item)) ?? codes.find((item) => item === "default");
  if (code === undefined) return undefined;
  return jsonSchemaOf(responses[code], doc);
}

function schemaShape(schema: Record<string, unknown> | undefined): "array" | "object" | "unknown" {
  if (schema === undefined) return "unknown";
  const type = Array.isArray(schema.type) ? schema.type.find((item) => item !== "null") : schema.type;
  if (type === "array" || schema.items !== undefined) return "array";
  if (type === "object" || schema.properties !== undefined) return "object";
  return "unknown";
}

function propertyNames(schema: Record<string, unknown> | undefined, doc: Record<string, unknown>): string[] | undefined {
  if (schema === undefined) return undefined;
  const target = schemaShape(schema) === "array" ? resolveSchema(doc, schema.items) : schema;
  const props = asRecord(target?.properties);
  if (props === undefined) return undefined;
  return Object.keys(props);
}

function nestedOwner(schema: Record<string, unknown> | undefined, doc: Record<string, unknown>, field: string): string | undefined {
  const target = schema !== undefined && schemaShape(schema) === "array" ? resolveSchema(doc, schema.items) : schema;
  const props = asRecord(target?.properties);
  if (props === undefined) return undefined;
  for (const [name, child] of Object.entries(props)) {
    const resolved = resolveSchema(doc, child);
    const inner = propertyNames(resolved, doc);
    if (inner !== undefined && inner.includes(field)) return name;
  }
  return undefined;
}

function pathMatches(specPath: string, callPath: string): boolean {
  const spec = specPath.split("/").filter((part) => part !== "");
  const call = callPath.split("/").filter((part) => part !== "");
  if (spec.length !== call.length) return false;
  return spec.every((part, index) => /^\{.+\}$/.test(part) || /^[:$]/.test(call[index] ?? "") || part === call[index]);
}

function fieldType(schema: Record<string, unknown> | undefined, doc: Record<string, unknown>, field: string): Record<string, unknown> | undefined {
  const target = schema !== undefined && schemaShape(schema) === "array" ? resolveSchema(doc, schema.items) : schema;
  const props = asRecord(target?.properties);
  if (props === undefined) return undefined;
  return resolveSchema(doc, props[field]);
}

export function contractMismatchProblems(contracts: SiblingContracts, ownOpenApi: unknown, ownCalls: readonly FrontendCall[]): string[] {
  const problems: string[] = [];
  const pairs: { backend: string; openapi: unknown; frontend: string; calls: readonly FrontendCall[] }[] = [];
  for (const backend of contracts.backends) pairs.push({ backend: backend.name, openapi: backend.openapi, frontend: "this frontend", calls: ownCalls });
  for (const frontend of contracts.frontends) pairs.push({ backend: "this backend", openapi: ownOpenApi, frontend: frontend.name, calls: frontend.calls });
  for (const pair of pairs) {
    const doc = asRecord(pair.openapi);
    const paths = asRecord(doc?.paths);
    if (doc === undefined || paths === undefined) continue;
    for (const call of pair.calls) {
      const where = pair.frontend + " " + call.file + " calls " + call.method + " " + call.path;
      const specPath = Object.keys(paths).find((candidate) => pathMatches(candidate, call.path));
      if (specPath === undefined) {
        problems.push("Fix: " + where + ", but the " + pair.backend + " openapi.json has no path " + call.path + ". Use a path from the backend contract.");
        continue;
      }
      const methods = asRecord(paths[specPath]) ?? {};
      const operation = asRecord(methods[call.method.toLowerCase()]);
      if (operation === undefined) {
        const available = Object.keys(methods).filter((item) => /^(get|post|put|patch|delete)$/i.test(item)).map((item) => item.toUpperCase());
        problems.push("Fix: " + where + ", but the " + pair.backend + " openapi.json defines " + specPath + " only for " + available.join(", ") + ". Use the method from the backend contract.");
        continue;
      }
      const requestSchema = jsonSchemaOf(operation.requestBody, doc);
      const requestProps = propertyNames(requestSchema, doc);
      if (requestProps !== undefined && call.requestFields.length > 0) {
        for (const field of call.requestFields) {
          if (requestProps.includes(field)) continue;
          problems.push("Fix: " + where + " sends request field " + field + ", but the " + pair.backend + " openapi.json request body for " + call.method + " " + specPath + " accepts " + (requestProps.join(", ") || "no fields") + ". Rename the field to match the backend contract.");
        }
      }
      const responseSchema = successResponse(operation, doc);
      const responseShape = schemaShape(responseSchema);
      if (call.responseShape === "array" && responseShape === "object") {
        problems.push("Fix: " + where + " reads the response as an array, but the " + pair.backend + " openapi.json response for " + call.method + " " + specPath + " is an object. Read the list field inside the response object.");
      }
      if (call.responseShape === "object" && responseShape === "array" && call.responseFields.length > 0) {
        problems.push("Fix: " + where + " reads the response as an object, but the " + pair.backend + " openapi.json response for " + call.method + " " + specPath + " is an array. Read fields from each array item.");
      }
      const responseProps = propertyNames(responseSchema, doc);
      if (responseProps === undefined) continue;
      for (const field of call.responseFields) {
        if (responseProps.includes(field)) continue;
        const owner = nestedOwner(responseSchema, doc, field);
        if (owner !== undefined) {
          problems.push("Fix: " + where + " reads response field " + field + " at the top level, but the " + pair.backend + " openapi.json nests it under " + owner + ". Read " + owner + "." + field + ".");
          continue;
        }
        problems.push("Fix: " + where + " reads response field " + field + ", but the " + pair.backend + " openapi.json response for " + call.method + " " + specPath + " has " + (responseProps.join(", ") || "no fields") + ". Use the response fields from the backend contract.");
      }
      if (call.responseShape === "array" && responseShape === "object") continue;
      for (const field of call.responseFields) {
        const declared = fieldType(responseSchema, doc, field);
        if (declared === undefined) continue;
      }
    }
  }
  return [...new Set(problems)];
}

export function siblingContractProblems(root: string): string[] {
  const contracts = readSiblingContractFile(root);
  if (contracts === undefined) return [];
  return contractMismatchProblems(contracts, readOpenApi(root), extractFrontendCalls(root));
}

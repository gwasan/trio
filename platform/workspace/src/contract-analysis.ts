import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export type Schema = {
  type?: string;
  properties?: Record<string, Schema>;
  items?: Schema;
  $ref?: string;
  allOf?: Schema[];
  [key: string]: unknown;
};

export type Call = {
  method: string;
  path: string;
  requestFields: string[];
  responseFields: string[];
  arrayFields: string[];
  responseShape: "array" | "object" | "unknown";
  file: string;
  via?: string;
  declaredTypes?: Record<string, string>;
};

export type Route = {
  method: string;
  path: string;
  source: "openapi" | "code";
  file?: string;
  request?: Schema;
  response?: Schema;
};

const ca_SKIP = new Set([".git", "node_modules", "dist", "coverage", "test-results", ".next", ".trio", ".trio-delivery", "scripts"]);
const ca_METHODS = ["get", "post", "put", "patch", "delete"];

function ca_walk(dir: string, root: string, found: string[], depth: number): void {
  if (depth > 8 || !existsSync(dir)) return;
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (ca_SKIP.has(name)) continue;
    const path = join(dir, name);
    let info;
    try {
      info = statSync(path);
    } catch {
      continue;
    }
    if (info.isDirectory()) ca_walk(path, root, found, depth + 1);
    else if (info.isFile()) found.push(relative(root, path).replaceAll("\\", "/"));
  }
}

export function listFiles(root: string): string[] {
  const found: string[] = [];
  ca_walk(root, root, found, 0);
  return found.sort();
}

function ca_readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

function ca_isSource(rel: string): boolean {
  if (!/\.(?:ts|tsx|js|jsx|mjs|cjs)$/i.test(rel)) return false;
  if (/(?:^|\/)tests?\//.test(rel) || /\.(?:test|spec)\./.test(rel)) return false;
  if (/\.d\.ts$/.test(rel)) return false;
  return true;
}

export function normalizePath(raw: string): string {
  let path = raw.trim();
  path = path.replace(/^[a-z]+:\/\/[^/]+/i, "");
  path = path.replace(/\$\{[^}]*\}/g, "");
  path = path.replace(/[?#].*$/, "");
  if (!path.startsWith("/")) path = "/" + path;
  path = path.replace(/\/{2,}/g, "/");
  if (path.length > 1) path = path.replace(/\/+$/, "");
  return path;
}

function joinPath(prefix: string, rest: string): string {
  return normalizePath("/" + prefix.replace(/^\/|\/$/g, "") + "/" + rest.replace(/^\/|\/$/g, ""));
}

function ca_balanced(text: string, open: number, openChar: string, closeChar: string): string {
  let depth = 0;
  let quote = "";
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    if (quote !== "") {
      if (ch === quote && text[i - 1] !== "\\") quote = "";
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "\`") {
      quote = ch;
      continue;
    }
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  return text.slice(open);
}

function ca_splitTopLevel(args: string): string[] {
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

function ca_objectEntries(literal: string): { key: string; value: string }[] {
  const inner = literal.slice(1, -1);
  const entries: { key: string; value: string }[] = [];
  for (const part of ca_splitTopLevel(inner)) {
    const match = /^\s*(?:["']([^"']+)["']|([A-Za-z_$][\w$]*))\s*(?::([\s\S]*))?$/.exec(part);
    const key = match?.[1] ?? match?.[2];
    if (key === undefined || key === "") continue;
    const value = match?.[3] === undefined ? key : match[3].trim();
    entries.push({ key, value });
  }
  return entries;
}

function ca_escapeName(name: string): string {
  return name.replace(/\$/g, "\\$");
}

function ca_literalSchema(value: string, text: string, depth: number): Schema {
  const v = value.trim();
  if (depth > 6) return {};
  if (/^["'\`]/.test(v)) return { type: "string" };
  if (/^-?\d/.test(v)) return { type: "number" };
  if (/^(?:true|false)\b/.test(v)) return { type: "boolean" };
  if (v.startsWith("[")) {
    const items = ca_splitTopLevel(v.slice(1, -1)).map((item) => ca_literalSchema(item, text, depth + 1));
    return { type: "array", items: items[0] ?? {} };
  }
  if (v.startsWith("{")) {
    const properties: Record<string, Schema> = {};
    for (const entry of ca_objectEntries(v)) properties[entry.key] = ca_literalSchema(entry.value, text, depth + 1);
    return { type: "object", properties };
  }
  if (/^new Date\b/.test(v) || /\.toISOString\(\)/.test(v) || /\.(?:trim|toLowerCase|toUpperCase|join|slice)\(\)/.test(v)) return { type: "string" };
  if (/^(?:String|Number|Boolean)\(/.test(v)) return { type: v.startsWith("Number") ? "number" : v.startsWith("Boolean") ? "boolean" : "string" };
  if (/\.length\b/.test(v) && !/\.\w+\(/.test(v.replace(/\.length\b/, ""))) return { type: "number" };
  if (/\.(?:map|filter|slice|concat)\(/.test(v)) return { type: "array", items: {} };
  const id = /^([A-Za-z_$][\w$]*)$/.exec(v)?.[1];
  if (id !== undefined) {
    const declared = new RegExp("(?:const|let|var)\\s+" + ca_escapeName(id) + "\\s*(?::\\s*([^=;]+?))?\\s*=\\s*([^;\\n]+)").exec(text);
    if (declared !== null) {
      const annotation = declared[1]?.trim();
      if (annotation !== undefined && annotation !== "") return ca_typeSchema(annotation, text, depth + 1);
      const init = (declared[2] ?? "").trim();
      if (init !== id) return ca_literalSchema(init, text, depth + 1);
    }
  }
  return {};
}

function ca_findTypeBody(name: string, text: string): { body: string; kind: "object" | "alias"; alias?: string } | undefined {
  const decl = new RegExp("(?:export\\s+)?(?:class|interface)\\s+" + ca_escapeName(name) + "\\b[^{]*\\{").exec(text);
  if (decl !== null) {
    const open = decl.index + decl[0].length - 1;
    return { body: ca_balanced(text, open, "{", "}"), kind: "object" };
  }
  const alias = new RegExp("(?:export\\s+)?type\\s+" + ca_escapeName(name) + "\\s*=\\s*").exec(text);
  if (alias !== null) {
    const rest = text.slice(alias.index + alias[0].length);
    if (rest.trimStart().startsWith("{")) {
      const open = alias.index + alias[0].length + rest.indexOf("{");
      return { body: ca_balanced(text, open, "{", "}"), kind: "object" };
    }
    return { body: "", kind: "alias", alias: rest.split(/;\n|\n\s*\n/)[0] ?? "" };
  }
  return undefined;
}

function ca_typeSchema(annotation: string, text: string, depth: number): Schema {
  const a = annotation.trim().replace(/^Promise<([\s\S]*)>$/, "$1").replace(/^readonly\s+/, "");
  if (depth > 6 || a === "") return {};
  if (!a.startsWith("{") && a.includes("|") && !/["']/.test(a)) {
    const union = a.split("|").map((part) => part.trim()).filter((part) => part !== "null" && part !== "undefined");
    if (union.length === 1) return ca_typeSchema(union[0] ?? "", text, depth + 1);
  }
  if (a === "string" || /^["']/.test(a) || /^\s*["'][^"']*["']\s*(\|\s*["'][^"']*["']\s*)+$/.test(a)) return { type: "string" };
  if (a === "number") return { type: "number" };
  if (a === "boolean") return { type: "boolean" };
  const arrayOf = /^([\s\S]+)\[\]$/.exec(a) ?? /^(?:Array|ReadonlyArray)<([\s\S]+)>$/.exec(a);
  if (arrayOf !== null) return { type: "array", items: ca_typeSchema(arrayOf[1] ?? "", text, depth + 1) };
  if (a.startsWith("{")) {
    const properties: Record<string, Schema> = {};
    for (const entry of ca_objectEntries(a.replace(/;/g, ","))) properties[entry.key] = ca_typeSchema(entry.value.replace(/\?$/, ""), text, depth + 1);
    return { type: "object", properties };
  }
  const name = /^([A-Za-z_$][\w$]*)$/.exec(a)?.[1];
  if (name === undefined) return {};
  const found = ca_findTypeBody(name, text);
  if (found === undefined) return {};
  if (found.kind === "alias") return ca_typeSchema(found.alias ?? "", text, depth + 1);
  const properties: Record<string, Schema> = {};
  const body = found.body.slice(1, -1);
  const memberRe = /(?:^|[;\n,])\s*(?:public\s+|readonly\s+)*([A-Za-z_$][\w$]*)\s*[?!]?\s*:\s*/g;
  for (const m of body.matchAll(memberRe)) {
    const start = (m.index ?? 0) + m[0].length;
    let end = start;
    let depthCount = 0;
    for (; end < body.length; end += 1) {
      const ch = body[end] ?? "";
      if (ch === "{" || ch === "<" || ch === "(" || ch === "[") depthCount += 1;
      if (ch === "}" || ch === ">" || ch === ")" || ch === "]") depthCount -= 1;
      if ((ch === ";" || ch === "\n" || ch === ",") && depthCount <= 0) break;
    }
    properties[m[1] ?? ""] = ca_typeSchema(body.slice(start, end), text, depth + 1);
  }
  return { type: "object", properties };
}

function ca_returnedSchemas(body: string, text: string): Schema[] {
  const schemas: Schema[] = [];
  for (const m of body.matchAll(/\breturn\s+/g)) {
    const start = (m.index ?? 0) + m[0].length;
    const rest = body.slice(start);
    const trimmed = rest.trimStart();
    const offset = start + (rest.length - trimmed.length);
    if (trimmed.startsWith("{")) schemas.push(ca_literalSchema(ca_balanced(body, offset, "{", "}"), text, 0));
    else if (trimmed.startsWith("[")) schemas.push(ca_literalSchema(ca_balanced(body, offset, "[", "]"), text, 0));
    else {
      const expr = trimmed.split(/;\n|\n/)[0] ?? "";
      const json = /(?:res|response)\.(?:json|send)\(\s*/.exec(trimmed);
      if (json !== null) {
        const at = json.index + json[0].length;
        if (trimmed[at] === "{") schemas.push(ca_literalSchema(ca_balanced(trimmed, at, "{", "}"), text, 0));
        else if (trimmed[at] === "[") schemas.push(ca_literalSchema(ca_balanced(trimmed, at, "[", "]"), text, 0));
        else schemas.push(ca_literalSchema(trimmed.slice(at).split(")")[0] ?? "", text, 0));
      } else schemas.push(ca_literalSchema(expr, text, 0));
    }
  }
  for (const m of body.matchAll(/\b(?:res|response)\.(?:json|send)\(\s*/g)) {
    const at = (m.index ?? 0) + m[0].length;
    if (body[at] === "{") schemas.push(ca_literalSchema(ca_balanced(body, at, "{", "}"), text, 0));
    else if (body[at] === "[") schemas.push(ca_literalSchema(ca_balanced(body, at, "[", "]"), text, 0));
  }
  return schemas;
}

function ca_mergeSchemas(list: Schema[]): Schema | undefined {
  const known = list.filter((s) => s.type !== undefined || s.properties !== undefined);
  if (known.length === 0) return undefined;
  const first = known[0] as Schema;
  if (first.type !== "object") return first;
  const properties: Record<string, Schema> = {};
  for (const s of known) {
    for (const [key, value] of Object.entries(s.properties ?? {})) {
      const previous = properties[key];
      properties[key] = previous === undefined || (previous.type === undefined && previous.properties === undefined) ? value : previous;
    }
  }
  return { type: "object", properties };
}

function ca_functionBodyAfter(text: string, from: number): { body: string; signature: string } {
  const open = text.indexOf("(", from);
  if (open < 0) return { body: "", signature: "" };
  const params = ca_balanced(text, open, "(", ")");
  let i = open + params.length;
  let signature = "";
  while (i < text.length && text[i] !== "{") {
    signature += text[i];
    i += 1;
  }
  if (i >= text.length) return { body: "", signature: params + signature };
  return { body: ca_balanced(text, i, "{", "}"), signature: params + signature };
}

export function backendCodeRoutes(root: string): Route[] {
  const routes: Route[] = [];
  const files = listFiles(root).filter(ca_isSource);
  const allText = files.map((rel) => ca_readText(join(root, rel))).join("\n");
  for (const rel of files) {
    const text = ca_readText(join(root, rel));
    const controllers = [...text.matchAll(/@Controller\(\s*(?:["'\`]([^"'\`]*)["'\`])?\s*\)/g)];
    for (const m of text.matchAll(/@(Get|Post|Put|Patch|Delete)\(\s*(?:["'\`]([^"'\`]*)["'\`])?\s*\)/g)) {
      const at = m.index ?? 0;
      const owner = controllers.filter((c) => (c.index ?? 0) < at).at(-1);
      const prefix = owner?.[1] ?? "";
      const path = joinPath(prefix, m[2] ?? "");
      const fn = ca_functionBodyAfter(text, at + m[0].length);
      const returnType = /\)\s*:\s*([^{]+?)\s*$/.exec(fn.signature.trim())?.[1];
      const schemas = ca_returnedSchemas(fn.body, text);
      if (returnType !== undefined) schemas.unshift(ca_typeSchema(returnType, allText, 0));
      const route: Route = { method: m[1]!.toUpperCase(), path, source: "code", file: rel };
      const response = ca_mergeSchemas(schemas);
      if (response !== undefined) route.response = response;
      const bodyParam = /@Body\(\s*\)\s*[A-Za-z_$][\w$]*\s*:\s*([A-Za-z_$][\w$]*)/.exec(fn.signature)?.[1];
      if (bodyParam !== undefined) {
        const request = ca_typeSchema(bodyParam, allText, 0);
        if (request.properties !== undefined) route.request = request;
      }
      routes.push(route);
    }
    for (const m of text.matchAll(/\b(?:app|router|server|fastify)\.(get|post|put|patch|delete)\(\s*["'\`]([^"'\`]+)["'\`]/g)) {
      const fn = ca_functionBodyAfter(text, (m.index ?? 0) + m[0].length);
      const route: Route = { method: m[1]!.toUpperCase(), path: normalizePath(m[2] ?? ""), source: "code", file: rel };
      const response = ca_mergeSchemas(ca_returnedSchemas(fn.body, text));
      if (response !== undefined) route.response = response;
      routes.push(route);
    }
    const nextRoute = /^(?:src\/)?app\/(.*)route\.(?:ts|js|tsx|jsx)$/.exec(rel);
    if (nextRoute !== null && /\bprocess\.env\.[A-Z_]*(?:API|BACKEND|SERVICE)[A-Z_]*BASE/.test(text) === false) {
      const path = ca_appRoutePath(nextRoute[1] ?? "");
      for (const m of text.matchAll(/export\s+(?:async\s+)?(?:function\s+|const\s+)(GET|POST|PUT|PATCH|DELETE)\b/g)) {
        const fn = ca_functionBodyAfter(text, (m.index ?? 0) + m[0].length);
        const route: Route = { method: m[1]!, path, source: "code", file: rel };
        const response = ca_mergeSchemas(ca_returnedSchemas(fn.body, text));
        if (response !== undefined) route.response = response;
        routes.push(route);
      }
    }
  }
  return routes;
}

function ca_appRoutePath(inner: string): string {
  const parts = inner.split("/").filter((part) => part !== "" && !/^\(.*\)$/.test(part) && !/^@/.test(part));
  return normalizePath("/" + parts.map((part) => part.replace(/^\[\.{0,3}([^\]]+)\]$/, "{$1}")).join("/"));
}

export function readOpenApiDocument(root: string): Record<string, unknown> | undefined {
  for (const name of ["packages/api-contract/openapi.json", "packages/api-contract/openapi.yaml", "packages/api-contract/openapi.yml", "openapi.json", "openapi.yaml", "openapi.yml"]) {
    const path = join(root, name);
    if (!existsSync(path)) continue;
    const text = ca_readText(path);
    try {
      const parsed = JSON.parse(text);
      return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function ca_record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function ca_resolve(doc: Record<string, unknown>, schema: unknown, depth = 0): Schema | undefined {
  const node = ca_record(schema) as Schema | undefined;
  if (node === undefined || depth > 8) return node;
  if (typeof node.$ref === "string" && node.$ref.startsWith("#/")) {
    let target: unknown = doc;
    for (const part of node.$ref.slice(2).split("/")) target = ca_record(target)?.[part.replaceAll("~1", "/").replaceAll("~0", "~")];
    return ca_resolve(doc, target, depth + 1);
  }
  if (Array.isArray(node.allOf)) {
    const merged: Schema = { ...node, properties: { ...(node.properties ?? {}) } };
    for (const part of node.allOf) {
      const resolved = ca_resolve(doc, part, depth + 1);
      if (resolved === undefined) continue;
      Object.assign(merged.properties as Record<string, Schema>, resolved.properties ?? {});
      if (merged.type === undefined && resolved.type !== undefined) merged.type = resolved.type;
      if (merged.items === undefined && resolved.items !== undefined) merged.items = resolved.items;
    }
    return merged;
  }
  return node;
}

function ca_jsonSchema(container: unknown, doc: Record<string, unknown>): Schema | undefined {
  const content = ca_record(ca_record(container)?.content);
  if (content === undefined) return undefined;
  for (const [type, media] of Object.entries(content)) {
    if (!/json/i.test(type)) continue;
    return ca_resolve(doc, ca_record(media)?.schema);
  }
  return undefined;
}

function ca_successSchema(operation: Record<string, unknown>, doc: Record<string, unknown>): Schema | undefined {
  const responses = ca_record(operation.responses);
  if (responses === undefined) return undefined;
  const codes = Object.keys(responses).sort();
  const code = codes.find((item) => /^2\d\d$/.test(item)) ?? codes.find((item) => item === "default");
  if (code === undefined) return undefined;
  return ca_jsonSchema(responses[code], doc);
}

export function backendContract(openapi: unknown, codeRoutes: readonly Route[]): Route[] {
  const routes: Route[] = [];
  const doc = ca_record(openapi);
  const paths = ca_record(doc?.paths);
  if (doc !== undefined && paths !== undefined) {
    for (const [path, item] of Object.entries(paths)) {
      const methods = ca_record(item) ?? {};
      for (const method of ca_METHODS) {
        const operation = ca_record(methods[method]);
        if (operation === undefined) continue;
        const route: Route = { method: method.toUpperCase(), path: normalizePath(path), source: "openapi" };
        const response = ca_successSchema(operation, doc);
        if (response !== undefined) route.response = response;
        const request = ca_jsonSchema(operation.requestBody, doc);
        if (request !== undefined) route.request = request;
        routes.push(route);
      }
    }
  }
  for (const code of codeRoutes) {
    const existing = routes.find((route) => route.method === code.method && ca_pathMatches(route.path, code.path));
    if (existing === undefined) {
      routes.push(code);
      continue;
    }
    if (code.file !== undefined) existing.file = code.file;
    if (code.response !== undefined) existing.response = ca_mergeSchemaPair(existing.response, code.response);
    if (existing.request === undefined && code.request !== undefined) existing.request = code.request;
  }
  return routes;
}

function ca_mergeSchemaPair(declared: Schema | undefined, code: Schema): Schema {
  if (declared === undefined) return code;
  const declaredShape = ca_shapeOf(declared);
  if (declaredShape === "unknown") return code;
  if (declaredShape === "object" && declared.properties === undefined && code.properties !== undefined) return code;
  if (declaredShape === "object" && code.properties !== undefined) {
    const properties: Record<string, Schema> = { ...(code.properties ?? {}) };
    for (const [key, value] of Object.entries(declared.properties ?? {})) {
      const fromCode = code.properties?.[key];
      properties[key] = fromCode === undefined ? value : ca_mergeSchemaPair(value, fromCode);
    }
    return { ...declared, type: "object", properties };
  }
  return declared;
}

function ca_shapeOf(schema: Schema | undefined): "array" | "object" | "string" | "unknown" {
  if (schema === undefined) return "unknown";
  const type = Array.isArray(schema.type) ? schema.type.find((item) => item !== "null") : schema.type;
  if (type === "array" || schema.items !== undefined) return "array";
  if (type === "object" || schema.properties !== undefined) return "object";
  if (type === "string") return "string";
  return "unknown";
}

function ca_pathMatches(specPath: string, callPath: string): boolean {
  const spec = specPath.split("/").filter((part) => part !== "");
  const call = callPath.split("/").filter((part) => part !== "");
  if (spec.length !== call.length) return false;
  return spec.every((part, index) => /^\{.+\}$/.test(part) || /^[:$\[{]/.test(call[index] ?? "") || part === call[index]);
}

type RawCall = Call & { index: number; responseVar: string; scope: string; absolute?: boolean };

function ca_isThirdPartyAbsoluteUrl(arg: string): boolean {
  const trimmed = arg.trim();
  const match = /^["'`](https?:\/\/([^/"'`\s:?#]+)(?::\d+)?)/i.exec(trimmed);
  if (match === null) return false;
  const host = (match[2] ?? "").toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "0.0.0.0" || host === "[::1]" || !host.includes(".")) return false;
  if (/\b(?:API_BASE|BACKEND_URL|API_URL|apiBase|backendUrl|apiOrigin)\b/i.test(trimmed)) return false;
  return true;
}

function ca_urlFromArgument(arg: string): string | undefined {
  if (ca_isThirdPartyAbsoluteUrl(arg)) return undefined;
  const parts = [...arg.matchAll(/(["'\`])((?:\\.|(?!\1)[^\\])*)\1/g)].map((match) => match[2] ?? "");
  if (parts.length === 0) return undefined;
  const joined = parts.join("").replace(/^[a-z]+:\/\/[^/]+/i, "");
  const literalPath = /(?:^|[}\s])(\/[A-Za-z0-9_\-./:$]*)/.exec(joined)?.[1];
  if (literalPath !== undefined) return normalizePath(literalPath);
  if (joined.startsWith("/")) return normalizePath(joined);
  return undefined;
}

function ca_functionScope(text: string, index: number): string {
  const before = text.slice(0, index);
  const starts = [...before.matchAll(/(?:export\s+)?(?:async\s+)?function\s+[\w$]+\s*\(|(?:const|let)\s+[\w$]+\s*=\s*(?:async\s*)?\(/g)];
  const last = starts.at(-1);
  const start = last?.index ?? Math.max(0, index - 1500);
  const rest = text.slice(index);
  const next = /\n(?:export\s+)?(?:async\s+)?function\s+[\w$]+\s*\(|\n(?:export\s+)?(?:const|let)\s+[\w$]+\s*=\s*(?:async\s*)?\(/.exec(rest);
  const end = next === null ? text.length : index + next.index;
  return text.slice(start, end);
}

function ca_destructuredKeys(list: string): string[] {
  return list.split(",").map((part) => part.trim().split(":")[0]?.trim() ?? "").filter((key) => /^[A-Za-z_$][\w$]*$/.test(key));
}

type Reads = { fields: Set<string>; arrayFields: Set<string>; shape: "array" | "object" | "unknown"; declared: Record<string, string>; whole: string; types: string };

function ca_maskCode(text: string): string {
  const out = text.split("");
  const tick = String.fromCharCode(96);
  const blank = (from: number, to: number): void => {
    for (let i = from; i < to && i < out.length; i += 1) if (out[i] !== "\n") out[i] = " ";
  };
  let i = 0;
  const template = (): void => {
    i += 1;
    while (i < text.length) {
      if (text[i] === "\\") {
        blank(i, i + 2);
        i += 2;
      } else if (text[i] === tick) {
        i += 1;
        return;
      } else if (text[i] === "$" && text[i + 1] === "{") {
        i += 2;
        code("}");
      } else {
        blank(i, i + 1);
        i += 1;
      }
    }
  };
  const jsxTag = (): void => {
    const closing = text[i + 1] === "/";
    i += 1;
    let selfClosing = false;
    while (i < text.length) {
      const ch = text[i] ?? "";
      if (ch === "{") {
        i += 1;
        code("}");
        continue;
      }
      if (ch === '"' || ch === "'") {
        const end = text.indexOf(ch, i + 1);
        const stop = end < 0 ? text.length : end;
        blank(i + 1, stop);
        i = stop + 1;
        continue;
      }
      if (ch === "/" && text[i + 1] === ">") selfClosing = true;
      if (ch === ">") {
        i += 1;
        break;
      }
      i += 1;
    }
    if (!closing && !selfClosing) jsxChildren();
  };
  const jsxChildren = (): void => {
    while (i < text.length) {
      const ch = text[i] ?? "";
      if (ch === "<") {
        const closing = text[i + 1] === "/";
        jsxTag();
        if (closing) return;
        continue;
      }
      if (ch === "{") {
        i += 1;
        code("}");
        continue;
      }
      blank(i, i + 1);
      i += 1;
    }
  };
  const code = (until: string): void => {
    let depth = 0;
    while (i < text.length) {
      const ch = text[i] ?? "";
      if (ch === "/" && text[i + 1] === "/") {
        const end = text.indexOf("\n", i);
        const stop = end < 0 ? text.length : end;
        blank(i, stop);
        i = stop;
        continue;
      }
      if (ch === "/" && text[i + 1] === "*") {
        const end = text.indexOf("*/", i + 2);
        const stop = end < 0 ? text.length : end + 2;
        blank(i, stop);
        i = stop;
        continue;
      }
      if (ch === '"' || ch === "'") {
        let j = i + 1;
        while (j < text.length && text[j] !== ch && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1;
        blank(i + 1, j);
        i = j + 1;
        continue;
      }
      if (ch === tick) {
        template();
        continue;
      }
      if (ch === "<" && /[A-Za-z>]/.test(text[i + 1] ?? "")) {
        const before = text.slice(Math.max(0, i - 12), i).trimEnd();
        if (/(?:^|[=(,{?:&|>]|\breturn)$/.test(before)) {
          jsxTag();
          continue;
        }
      }
      if (ch === "{" && until === "}") depth += 1;
      if (ch === "}" && until === "}") {
        if (depth === 0) {
          i += 1;
          return;
        }
        depth -= 1;
      }
      i += 1;
    }
  };
  code("");
  return out.join("");
}

function ca_readsOfVariable(text: string, variable: string, reads: Reads, depth: number, nestedPrefix: boolean): void {
  if (depth > 4) return;
  const v = ca_escapeName(variable);
  const arrayMethods = "(?:map|filter|forEach|find|some|slice|flatMap|reduce|every|sort)";
  if (new RegExp("\\b" + v + "(?:\\?\\.|\\.)" + arrayMethods + "\\s*\\(").test(text) || new RegExp("\\.\\.\\.\\s*" + v + "\\b").test(text) || new RegExp("\\b" + v + "\\s*\\[\\s*\\d").test(text) || new RegExp("Array\\.isArray\\(\\s*" + v + "\\s*\\)").test(text)) {
    if (!nestedPrefix) reads.shape = "array";
  }
  for (const m of text.matchAll(new RegExp("(?<![\\w$.])" + v + "(?:\\?\\.|\\.)([A-Za-z_$][\\w$]*)", "g"))) {
    const field = m[1] ?? "";
    if (field === "" || field === "length" || /^(?:map|filter|forEach|find|some|slice|flatMap|reduce|every|sort|join|includes|indexOf|concat)$/.test(field)) continue;
    reads.fields.add(field);
    const after = text.slice((m.index ?? 0) + m[0].length);
    if (/^(?:\?\.|\.)(?:map|filter|forEach|find|some|flatMap|reduce|every)\s*\(/.test(after)) reads.arrayFields.add(field);
    if (reads.shape === "unknown") reads.shape = "object";
  }
  for (const m of text.matchAll(new RegExp("(?:const|let|var)\\s+\\{([^}]*)\\}\\s*=\\s*" + v + "\\b", "g"))) {
    for (const key of ca_destructuredKeys(m[1] ?? "")) reads.fields.add(key);
    if (reads.shape === "unknown") reads.shape = "object";
  }
  for (const m of text.matchAll(new RegExp("\\bset([A-Z][\\w$]*)\\(\\s*" + v + "\\s*\\)", "g"))) {
    let state = (m[1] ?? "").charAt(0).toLowerCase() + (m[1] ?? "").slice(1);
    const whole = reads.whole;
    const setter = "set" + (m[1] ?? "");
    const pair = new RegExp("\\[\\s*([A-Za-z_$][\\w$]*)\\s*,\\s*" + ca_escapeName(setter) + "\\s*\\]\\s*=\\s*(?:React\\.)?useState(?:\\s*<([^\\n]*?)>)?\\s*\\(").exec(whole);
    if (pair !== null && pair[1] !== undefined) state = pair[1];
    ca_readsOfVariable(whole, state, reads, depth + 1, nestedPrefix);
    if (pair !== null && pair[2] !== undefined) ca_recordDeclaration(pair[2], reads);
    const seen = new Set<string>([state]);
    const queue = [state];
    while (queue.length > 0) {
      const current = queue.shift() as string;
      ca_readsOfDerivedItems(whole, current, reads);
      const c = ca_escapeName(current);
      for (const d of whole.matchAll(new RegExp("(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*(?:\\[\\s*\\.\\.\\.\\s*" + c + "\\s*\\]|" + c + "(?:\\?\\.|\\.)(?:filter|slice|map)\\s*\\()", "g"))) {
        if (d[1] !== undefined && !seen.has(d[1])) {
          seen.add(d[1]);
          queue.push(d[1]);
        }
      }
      for (const d of whole.matchAll(new RegExp("\\bset([A-Z][\\w$]*)\\(\\s*" + c + "\\s*\\)", "g"))) {
        const next = new RegExp("\\[\\s*([A-Za-z_$][\\w$]*)\\s*,\\s*set" + (d[1] ?? "") + "\\s*\\]").exec(whole)?.[1];
        if (next !== undefined && !seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
  }
  for (const m of text.matchAll(new RegExp("(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*" + v + "\\s*;", "g"))) {
    if (m[1] !== undefined && m[1] !== variable) ca_readsOfVariable(text, m[1], reads, depth + 1, nestedPrefix);
  }
}

function ca_readsOfDerivedItems(text: string, arrayVar: string, reads: Reads): void {
  const v = ca_escapeName(arrayVar);
  const params = new Set<string>();
  for (const m of text.matchAll(new RegExp("\\b" + v + "(?:\\?\\.|\\.)(?:map|filter|forEach|find|some|flatMap|every)\\s*\\(\\s*(?:\\(\\s*)?([A-Za-z_$][\\w$]*)", "g"))) if (m[1] !== undefined) params.add(m[1]);
  for (const m of text.matchAll(new RegExp("\\(\\s*([A-Za-z_$][\\w$]*)\\s*(?:,\\s*[A-Za-z_$][\\w$]*\\s*)?\\)\\s*=>\\s*\\{?[^{}]*\\b" + v + "\\b", "g"))) if (m[1] !== undefined) params.add(m[1]);
  for (const param of params) {
    for (const m of text.matchAll(new RegExp("(?<![\\w$.])" + ca_escapeName(param) + "(?:\\?\\.|\\.)([A-Za-z_$][\\w$]*)", "g"))) {
      const field = m[1] ?? "";
      if (field !== "" && field !== "length") reads.fields.add(field);
    }
  }
}

function ca_rawCalls(rel: string, text: string): RawCall[] {
  const calls: RawCall[] = [];
  const masked = ca_maskCode(text);
  for (const match of masked.matchAll(/(?:(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*)?(?:await\s+)?(?<![\w$.])fetch\s*\(/g)) {
    const before = masked.slice(Math.max(0, (match.index ?? 0) - 24), match.index ?? 0);
    if (/\bfunction\s+$/.test(before)) continue;
    const open = (match.index ?? 0) + match[0].length - 1;
    const args = ca_balanced(text, open, "(", ")");
    const parts = ca_splitTopLevel(args.slice(1, -1));
    const url = ca_urlFromArgument(parts[0] ?? "");
    if (url === undefined) continue;
    const options = parts.slice(1).join(",");
    const method = (/method\s*:\s*["'\`]([A-Za-z]+)["'\`]/.exec(options)?.[1] ?? "GET").toUpperCase();
    const requestFields: string[] = [];
    const scope = ca_functionScope(text, match.index ?? 0);
    const stringify = /JSON\.stringify\(\s*\{/.exec(options);
    if (stringify !== null) {
      requestFields.push(...ca_objectEntries(ca_balanced(options, options.indexOf("{", stringify.index), "{", "}")).map((e) => e.key));
    } else {
      const bodyVar = /body\s*:\s*JSON\.stringify\(\s*([A-Za-z_$][\w$]*)\s*\)/.exec(options)?.[1];
      if (bodyVar !== undefined) {
        const literal = new RegExp("(?:const|let|var)\\s+" + ca_escapeName(bodyVar) + "\\s*=\\s*\\{").exec(scope);
        if (literal !== null) requestFields.push(...ca_objectEntries(ca_balanced(scope, scope.indexOf("{", literal.index), "{", "}")).map((e) => e.key));
      }
    }
    calls.push({ absolute: /["'\x60]https?:\/\//.test(parts[0] ?? ""), method, path: url, requestFields: [...new Set(requestFields)].sort(), responseFields: [], arrayFields: [], responseShape: "unknown", file: rel, index: match.index ?? 0, responseVar: match[1] ?? "", scope });
  }
  return calls;
}

function ca_containingBlock(code: string, index: number): string {
  let depth = 0;
  let start = 0;
  for (let i = index - 1; i >= 0; i -= 1) {
    if (code[i] === "}") depth += 1;
    else if (code[i] === "{") {
      if (depth === 0) {
        start = i;
        break;
      }
      depth -= 1;
    }
  }
  depth = 0;
  for (let i = index; i < code.length; i += 1) {
    if (code[i] === "{") depth += 1;
    else if (code[i] === "}") {
      if (depth === 0) return code.slice(start, i + 1);
      depth -= 1;
    }
  }
  return code.slice(start);
}

function ca_recordDeclaration(annotation: string, reads: Reads): void {
  let a = annotation.trim().replace(/^Promise<([\s\S]*)>$/, "$1");
  a = a.split("|").map((part) => part.trim()).filter((part) => part !== "null" && part !== "undefined").join(" | ");
  if (a === "" || /^(?:any|unknown|Record<.*>|object)$/.test(a)) return;
  const schema = ca_typeSchema(a, reads.types, 0);
  if (schema.type === "array") {
    reads.shape = "array";
    return;
  }
  for (const [key, value] of Object.entries(schema.properties ?? {})) {
    if (typeof value.type === "string") reads.declared[key] = value.type;
    else if (!(key in reads.declared)) reads.declared[key] = "";
  }
}

function ca_responseReads(text: string, call: RawCall, types: string): Reads {
  const masked = ca_maskCode(text);
  const reads: Reads = { fields: new Set(), arrayFields: new Set(), shape: "unknown", declared: {}, whole: masked, types };
  if (call.responseVar === "") return reads;
  const escaped = ca_escapeName(call.responseVar);
  const scope = ca_containingBlock(masked, call.index);
  const rawScopeStart = masked.indexOf(scope);
  const rawScope = rawScopeStart >= 0 ? text.slice(rawScopeStart, rawScopeStart + scope.length) : call.scope;
  for (const m of scope.matchAll(new RegExp("(?:const|let|var)\\s+\\{([^}]*)\\}\\s*=\\s*\\(?\\s*(?:await\\s+)?" + escaped + "\\.json\\(\\)", "g"))) {
    for (const key of ca_destructuredKeys(m[1] ?? "")) reads.fields.add(key);
    reads.shape = "object";
  }
  if (new RegExp("(?:const|let|var)\\s+\\[[^\\]]*\\]\\s*=\\s*\\(?\\s*(?:await\\s+)?" + escaped + "\\.json\\(\\)").test(scope)) reads.shape = "array";
  for (const m of scope.matchAll(new RegExp("\\(\\s*await\\s+" + escaped + "\\.json\\(\\)\\s*\\)\\s*\\.([A-Za-z_$][\\w$]*)", "g"))) if (m[1] !== undefined) reads.fields.add(m[1]);

  const typeName = "([A-Za-z_$][\\w$]*(?:\\[\\])?)";
  for (const m of rawScope.matchAll(new RegExp(escaped + "\\.json\\s*<\\s*" + typeName + "\\s*>", "g"))) ca_recordDeclaration(m[1] ?? "", reads);
  for (const m of rawScope.matchAll(new RegExp(escaped + "\\.json\\(\\)\\s*\\)?\\s+as\\s+" + typeName, "g"))) ca_recordDeclaration(m[1] ?? "", reads);
  for (const m of rawScope.matchAll(new RegExp("(?:const|let|var)\\s+[A-Za-z_$][\\w$]*\\s*:\\s*" + typeName + "\\s*=\\s*\\(?\\s*(?:await\\s+)?" + escaped + "\\.json\\(", "g"))) ca_recordDeclaration(m[1] ?? "", reads);

  for (const m of scope.matchAll(new RegExp("(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*(?::[^=;\\n]+)?=\\s*\\(?\\s*(?:await\\s+)?" + escaped + "\\.json\\(", "g"))) {
    const name = m[1];
    if (name === undefined) continue;
    const preceding = scope.slice(0, m.index ?? 0);
    const condition = preceding.slice(preceding.lastIndexOf("if"));
    const inner = ca_containingBlock(scope, m.index ?? 0);
    const errorBranch = new RegExp("^if\\s*\\([^)]*(?:!\\s*" + escaped + "\\.ok|" + escaped + "\\.status\\s*(?:>=|!==|>))[^)]*\\)\\s*\\{").test(condition);
    if (errorBranch && inner !== scope && inner.includes(m[0])) continue;
    ca_readsOfVariable(scope, name, reads, 0, false);
    for (const cast of rawScope.matchAll(new RegExp("(?<![\\w$.])" + ca_escapeName(name) + "\\s+as\\s+" + typeName, "g"))) ca_recordDeclaration(cast[1] ?? "", reads);
  }
  return reads;
}

export function frontendOwnRoutes(root: string): { method: string; path: string; file: string }[] {
  const routes: { method: string; path: string; file: string }[] = [];
  for (const rel of listFiles(root)) {
    const app = /^(?:apps\/[^/]+\/)?(?:src\/)?app\/((?:.*\/)?)route\.(?:ts|js|tsx|jsx)$/.exec(rel);
    const pages = /^(?:apps\/[^/]+\/)?(?:src\/)?pages\/(api\/.*)\.(?:ts|js|tsx|jsx)$/.exec(rel);
    if (app === null && pages === null) continue;
    const text = ca_readText(join(root, rel));
    let path: string;
    if (app !== null) path = ca_appRoutePath(app[1] ?? "");
    else {
      const inner = (pages?.[1] ?? "").replace(/\/index$/, "");
      path = normalizePath("/" + inner.replace(/\[\.{0,3}([^\]]+)\]/g, "{$1}"));
    }
    const methods = new Set<string>();
    for (const m of text.matchAll(/export\s+(?:async\s+)?(?:function\s+|const\s+)(GET|POST|PUT|PATCH|DELETE)\b/g)) methods.add(m[1] ?? "");
    if (methods.size === 0) for (const method of ca_METHODS) methods.add(method.toUpperCase());
    for (const method of methods) routes.push({ method, path, file: rel });
  }
  return routes;
}

export function extractFrontendCalls(root: string): Call[] {
  const own = frontendOwnRoutes(root);
  const files = listFiles(root).filter(ca_isSource);
  const raw: { call: RawCall; text: string }[] = [];
  for (const rel of files) {
    const text = ca_readText(join(root, rel));
    if (!/\bfetch\s*\(/.test(text)) continue;
    for (const call of ca_rawCalls(rel, text)) raw.push({ call, text });
  }
  const proxies = new Map<string, { method: string; path: string }[]>();
  for (const route of own) {
    const targets = raw.filter((item) => item.call.file === route.file && item.call.method === route.method).map((item) => ({ method: item.call.method, path: item.call.path }));
    if (targets.length > 0) proxies.set(route.method + " " + route.path, targets);
  }
  const out: Call[] = [];
  const frontendTypes = files.filter((rel) => /\.(?:ts|tsx)$/.test(rel)).map((rel) => ca_readText(join(root, rel))).join("\n");
  for (const { call, text } of raw) {
    const reads = ca_responseReads(text, call, text + "\n" + frontendTypes);
    const base: Call = { method: call.method, path: call.path, requestFields: call.requestFields, responseFields: [...reads.fields].sort(), arrayFields: [...reads.arrayFields].sort(), responseShape: reads.shape, file: call.file };
    if (Object.keys(reads.declared).length > 0) base.declaredTypes = reads.declared;
    const owned = call.absolute === true ? undefined : own.find((route) => route.method === call.method && ca_pathMatches(route.path, call.path) && route.file !== call.file);
    if (owned === undefined) {
      out.push(base);
      continue;
    }
    const targets = proxies.get(owned.method + " " + owned.path) ?? [];
    for (const target of targets) out.push({ ...base, path: target.path, via: call.path });
  }
  const merged = new Map<string, Call>();
  for (const call of out) {
    const key = [call.method, call.path, call.file, call.requestFields.join(","), call.responseFields.join(","), call.responseShape, JSON.stringify(call.declaredTypes ?? {})].join("|");
    if (!merged.has(key)) merged.set(key, call);
  }
  return [...merged.values()];
}

function ca_describe(schema: Schema | undefined): string {
  const shape = ca_shapeOf(schema);
  if (shape === "object") return "an object with " + (Object.keys(schema?.properties ?? {}).join(", ") || "no declared fields");
  if (shape === "array") return "an array";
  if (shape === "string") return "a string";
  return "an unknown shape";
}

function ca_propertySchema(schema: Schema | undefined, field: string): Schema | undefined {
  if (schema === undefined) return undefined;
  const target = ca_shapeOf(schema) === "array" ? schema.items : schema;
  return target?.properties?.[field];
}

function ca_nestedOwner(schema: Schema | undefined, field: string): string | undefined {
  if (schema === undefined) return undefined;
  const target = ca_shapeOf(schema) === "array" ? schema.items : schema;
  for (const [name, child] of Object.entries(target?.properties ?? {})) {
    const inner = ca_shapeOf(child) === "array" ? child.items : child;
    if (inner?.properties !== undefined && field in inner.properties) return name;
  }
  return undefined;
}

export function compareCalls(backendName: string, routes: readonly Route[], frontendName: string, calls: readonly Call[]): string[] {
  const problems: string[] = [];
  const implemented = routes.filter((route) => route.file !== undefined).map((route) => route.method + " " + route.path);
  for (const call of calls) {
    const label = frontendName + " " + call.file + " calls " + call.method + " " + call.path + (call.via === undefined ? "" : " (via its own route " + call.via + ")");
    const samePath = routes.filter((route) => ca_pathMatches(route.path, call.path));
    const route = samePath.find((item) => item.method === call.method);
    if (route === undefined) {
      const where = implemented.length > 0 ? " The backend code implements: " + [...new Set(implemented)].join(", ") + "." : "";
      const frontendGate = frontendName === "this frontend";
      if (samePath.length > 0) {
        const fix = frontendGate
          ? "The frontend uses a method the backend does not implement for this path. Change the frontend method, or ask the backend team to add " + call.method + "."
          : "The backend is missing " + call.method + " for " + call.path + ", which the frontend calls. Add " + call.method + " to the backend.";
        problems.push("Fix: " + label + ", but the " + backendName + " backend has " + call.path + " only for " + samePath.map((item) => item.method).join(", ") + ". " + fix + where);
      } else {
        const fix = frontendGate
          ? "The frontend calls a route the backend does not serve. Change the frontend to an existing backend route, or ask the backend team to add " + call.method + " " + call.path + "."
          : "The backend is missing " + call.method + " " + call.path + ", which the frontend calls. Add this route to the backend, or update the frontend call.";
        problems.push("Fix: " + label + ", but neither the " + backendName + " backend code nor its openapi.json has a route for " + call.path + ". " + fix + where);
      }
      continue;
    }
    const source = route.source === "openapi" ? "openapi.json" : "contract inferred from code";
    const requestProps = route.request?.properties === undefined ? undefined : Object.keys(route.request.properties);
    if (requestProps !== undefined) {
      for (const field of call.requestFields) {
        if (requestProps.includes(field)) continue;
        problems.push("Fix: " + label + " sends request field " + field + ", but the " + backendName + " " + source + " request body for " + call.method + " " + route.path + " accepts " + (requestProps.join(", ") || "no fields") + ". Rename the field to match the backend contract.");
      }
    }
    const response = route.response;
    const responseLabel = route.file === undefined ? source + " response" : "response";
    const shape = ca_shapeOf(response);
    if (call.responseShape === "array" && shape === "object") {
      const lists = Object.entries(response?.properties ?? {}).filter(([, child]) => ca_shapeOf(child) === "array").map(([name]) => name);
      problems.push("Fix: " + label + " reads the response as an array, but the " + backendName + " " + responseLabel + " for " + call.method + " " + route.path + " is " + ca_describe(response) + "." + (lists.length > 0 ? " Read the list field " + lists.join(" or ") + "." : ""));
      if (lists.length === 1) {
        const list = lists[0] as string;
        const itemProps = response?.properties?.[list]?.items?.properties;
        if (itemProps !== undefined) {
          const available = Object.keys(itemProps);
          const missing = call.responseFields.filter((field) => !available.includes(field));
          if (missing.length > 0) problems.push("Fix: " + label + " reads item fields " + missing.join(", ") + ", but items in " + list + " from the " + backendName + " " + responseLabel + " for " + call.method + " " + route.path + " have " + (available.join(", ") || "no fields") + ". Use the item fields the backend returns.");
        }
      }
      continue;
    }
    if (call.responseShape === "object" && shape === "array" && call.responseFields.length > 0) {
      problems.push("Fix: " + label + " reads the response as an object, but the " + backendName + " " + responseLabel + " for " + call.method + " " + route.path + " is an array. Read fields from each array item.");
    }
    if (response === undefined || (shape === "object" && response.properties === undefined)) continue;
    const props = shape === "array" ? Object.keys(response.items?.properties ?? {}) : Object.keys(response.properties ?? {});
    if (shape !== "array" && shape !== "object") continue;
    for (const field of call.responseFields) {
      if (props.includes(field)) continue;
      const owner = ca_nestedOwner(response, field);
      if (owner !== undefined) {
        const ownerSchema = (shape === "array" ? response.items : response)?.properties?.[owner];
        const suggestion = ca_shapeOf(ownerSchema) === "array"
          ? ". Read " + field + " from each item in " + owner + "."
          : ". Read " + owner + "." + field + ".";
        const nestedIn = route.file === undefined ? source + "" : "response for " + call.method + " " + route.path;
        problems.push("Fix: " + label + " reads response field " + field + " at the top level, but the " + backendName + " " + nestedIn + " nests it under " + owner + suggestion);
        continue;
      }
      problems.push("Fix: " + label + " reads response field " + field + ", but the " + backendName + " " + responseLabel + " for " + call.method + " " + route.path + " has " + (props.join(", ") || "no fields") + ". Use the response fields the backend returns.");
    }
    for (const field of call.arrayFields) {
      const declared = ca_propertySchema(response, field);
      if (declared === undefined || ca_shapeOf(declared) === "array" || ca_shapeOf(declared) === "unknown") continue;
      problems.push("Fix: " + label + " reads response field " + field + " as a list, but the " + backendName + " " + responseLabel + " for " + call.method + " " + route.path + " returns " + field + " as " + ca_describe(declared) + ". The backend field and the frontend use disagree: return " + field + " as a list, or use it as " + ca_describe(declared) + " in the frontend.");
    }
    for (const [field, expected] of Object.entries(call.declaredTypes ?? {})) {
      const actual = ca_propertySchema(response, field)?.type;
      if (expected === "" || typeof actual !== "string") continue;
      const normalize = (t: string): string => t === "integer" ? "number" : t;
      if (normalize(expected) === normalize(actual)) continue;
      if (expected === "array" && call.arrayFields.includes(field)) continue;
      problems.push("Fix: " + label + " declares response field " + field + " as " + expected + ", but the " + backendName + " " + responseLabel + " for " + call.method + " " + route.path + " returns " + field + " as " + actual + ". Make the frontend type and the backend response agree on " + field + ".");
    }
  }
  return [...new Set(problems)].map((problem) => problem.replaceAll("the this backend", "this backend").replaceAll("this backend backend", "this backend"));
}

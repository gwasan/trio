import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const SKIP = new Set([".git", "node_modules", "dist", "coverage", "test-results", ".trio", ".trio-delivery"]);

export type RepoIndex = {
  readonly files: readonly string[];
  readonly packages: readonly string[];
  readonly routes: readonly string[];
  readonly components: readonly string[];
  readonly tests: readonly string[];
  readonly schemas: readonly string[];
  readonly tokens: readonly string[];
  readonly testScript?: string | undefined;
};

function walk(root: string, dir: string, found: string[]): void {
  if (!existsSync(dir)) return;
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
      walk(root, path, found);
      continue;
    }
    if (info.isFile()) found.push(relative(root, path).replaceAll("\\", "/"));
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

function rootTestScript(root: string): string | undefined {
  const pkg = readJson(join(root, "package.json"));
  const scripts = pkg?.scripts;
  if (typeof scripts !== "object" || scripts === null || Array.isArray(scripts)) return undefined;
  const test = (scripts as Record<string, unknown>).test;
  return typeof test === "string" && test.trim() !== "" ? test.trim() : undefined;
}

function packageNames(root: string, files: readonly string[]): string[] {
  const names = new Set<string>();
  for (const file of files) {
    if (!file.endsWith("package.json")) continue;
    const pkg = readJson(join(root, file));
    if (typeof pkg?.name === "string" && pkg.name.trim() !== "") names.add(pkg.name.trim());
  }
  return [...names].sort();
}

function extractRoutes(root: string, files: readonly string[]): string[] {
  const routes = new Set<string>();
  const pattern =
    /(?:req\.url\s*===?\s*|pathname\s*===?\s*|url\s*===?\s*|path\s*[:=]\s*|\.(?:get|post|put|patch|delete|all)\(\s*)['"`](\/[^'"`\s]*)['"`]/gi;
  for (const file of files) {
    if (!/\.(?:js|ts|mjs|cjs|tsx|jsx)$/i.test(file)) continue;
    let body = "";
    try {
      body = readFileSync(join(root, file), "utf8");
    } catch {
      continue;
    }
    for (const match of body.matchAll(pattern)) {
      const route = match[1];
      if (route !== undefined && route !== "") routes.add(route);
    }
    if (/(^|\/)routes?\//.test(file) || /routes?\.(?:js|ts)$/.test(file)) routes.add(file);
  }
  return [...routes].sort();
}

function extractTokens(root: string, files: readonly string[]): string[] {
  const tokens = new Set<string>();
  for (const file of files) {
    if (!/\.(?:css|scss|html|js|jsx|ts|tsx)$/i.test(file)) continue;
    let body = "";
    try {
      body = readFileSync(join(root, file), "utf8");
    } catch {
      continue;
    }
    for (const match of body.matchAll(/--[a-z0-9-]{2,40}/gi)) tokens.add(match[0].toLowerCase());
    for (const match of body.matchAll(/#[0-9a-fA-F]{6}\b/g)) tokens.add(match[0].toLowerCase());
  }
  return [...tokens].sort();
}

export function indexRepository(root: string | undefined): RepoIndex {
  if (root === undefined || root === "" || !existsSync(root)) {
    return { files: [], packages: [], routes: [], components: [], tests: [], schemas: [], tokens: [] };
  }
  const files: string[] = [];
  walk(root, root, files);
  files.sort();
  return {
    files,
    packages: packageNames(root, files),
    routes: extractRoutes(root, files),
    components: files.filter((file) => /\.(?:html|css|jsx|tsx|vue)$/i.test(file) || /(^|\/)components\//.test(file)),
    tests: files.filter((file) => /(?:^|\/)tests?\//.test(file) || /\.(?:test|spec)\./i.test(file)),
    schemas: files.filter(
      (file) => file.endsWith(".schema.json") || file.includes("/schemas/") || file.endsWith("schema.ts") || file.endsWith("schema.json"),
    ),
    tokens: extractTokens(root, files),
    ...(rootTestScript(root) === undefined ? {} : { testScript: rootTestScript(root) }),
  };
}

export function formatRepoIndex(index: RepoIndex): string {
  const lines = [
    `Packages: ${index.packages.join(", ") || "none"}`,
    `Routes: ${index.routes.join(", ") || "none"}`,
    `Components: ${index.components.join(", ") || "none"}`,
    `Tests: ${index.tests.join(", ") || "none"}`,
    `Test script: ${index.testScript ?? "none"}`,
    `Schemas: ${index.schemas.join(", ") || "none"}`,
    `Design tokens: ${index.tokens.join(", ") || "none"}`,
    `Files:\n${index.files.join("\n") || "(empty)"}`,
  ];
  return lines.join("\n");
}

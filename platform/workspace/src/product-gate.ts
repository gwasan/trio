import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, relative } from "node:path";

import { readCharterSnapshot, writeCharterSnapshot } from "./charter.ts";
import ts from "typescript";
import { resolveStackAdapter } from "./adapters/index.ts";
import { journeyLocationsSource } from "./journey-locations.ts";
import { turborepoCharterEntries } from "./turborepo-layout.ts";
import { loadProductPolicyFile, type QualityTools } from "./policy.ts";
import { affectedDeployableApps, isTurboAppsMonorepo } from "./monorepo-apps.ts";

const HARDCODED_PORT = /(?:listen\s*\(\s*(?:3000|8080)\b)|(?::(?:3000|8080)\b)|(?:PORT\s*(?:\|\||\?\?|=)\s*(?:3000|8080)\b)/;
const HARDCODED_PORT_3002 = /(?:listen\s*\(\s*3002\b)|(?::3002\b)|(?:PORT\s*(?:\|\||\?\?|=)\s*['"]?3002\b)|(?:['"]-p['"]\s*,\s*['"]?3002\b)|(?:-p\s+3002\b)/;
const NESTED_BUILD_IN_TEST = /\b(?:npm\s+run\s+build|pnpm\s+(?:run\s+)?build|next\s+build)\b|next[/\\]dist[/\\]bin[/\\]next["'`\s,\]\)]+["'`]build["'`]/i;
const JEST_HOOK = /\b(?:beforeAll|afterAll|test\.beforeAll|test\.afterAll)\b/;
const JEST_EXPECT = /\bexpect\s*\([^)]*\)\s*\.(?:toBe|toEqual|toContain|toMatch|toHaveLength|toBeTruthy|toBeFalsy|toBeDefined|toBeNull|toThrow)\b/;
const NODE_TEST_IMPORT = /(?:from\s+['"]node:test['"]|require\(\s*['"]node:test['"]\s*\))/;
const ESM_IMPORT_FROM = /\bimport\s+(?:type\s+)?(?:[\w*$]|\{|\*|["'])[\s\S]*?\bfrom\s+['"][^'"]+['"]/;
const SECRET =
  /(?:AKIA|ASIA)[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|aws_secret_access_key\s*[:=]/i;

function walkFiles(root: string, found: string[]): void {
  if (!existsSync(root)) return;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (dir === undefined) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist" || entry.name === ".next" || entry.name === ".turbo" || entry.name === "out") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(path);
        continue;
      }
      found.push(path);
    }
  }
}

function isTestFile(root: string, path: string): boolean {
  const rel = relative(root, path).replaceAll("\\", "/");
  const base = rel.split("/").at(-1) ?? rel;
  if (/\.(?:test|spec)\./i.test(base)) return true;
  if (/^test\.(?:js|mjs|cjs|ts)$/i.test(base)) return true;
  return /(?:^|\/)(?:tests?|e2e)\//.test(rel);
}

function isNextjsDir(dir: string): boolean {
  if (
    existsSync(join(dir, "next.config.js")) ||
    existsSync(join(dir, "next.config.mjs")) ||
    existsSync(join(dir, "next.config.ts"))
  ) {
    return true;
  }
  const pkgPath = join(dir, "package.json");
  if (!existsSync(pkgPath)) return false;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
    };
    return pkg.dependencies?.next !== undefined || pkg.devDependencies?.next !== undefined;
  } catch {
    return false;
  }
}

function isNextjsRepo(root: string): boolean {
  if (isNextjsDir(root)) return true;
  const appsDir = join(root, "apps");
  if (!existsSync(appsDir)) return false;
  try {
    for (const entry of readdirSync(appsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && isNextjsDir(join(appsDir, entry.name))) return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function packageUsesNodeTest(root: string): boolean {
  const pkgPath = join(root, "package.json");
  if (!existsSync(pkgPath)) return false;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: { test?: unknown } };
    return typeof pkg.scripts?.test === "string" && /\bnode\s+--test\b/i.test(pkg.scripts.test);
  } catch {
    return false;
  }
}

function packageUsesModuleType(root: string): boolean {
  const pkgPath = join(root, "package.json");
  if (!existsSync(pkgPath)) return false;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { type?: unknown };
    return pkg.type === "module";
  } catch {
    return false;
  }
}

export function sourceGrepOnlyTest(text: string): boolean {
  if (!/\breadFileSync\s*\(|\breadFile\s*\(/.test(text)) return false;
  if (!/\.includes\s*\(|\.match\s*\(|\.test\s*\(|\.search\s*\(|\bnew RegExp\b/.test(text)) return false;
  const reads = [...text.matchAll(/\bread(?:FileSync|File)\s*\(\s*['"]([^'"$]+)['"]/g)].map((match) => match[1] ?? "");
  if (reads.length === 0 || !reads.every((path) => /\.(?:[cm]?[jt]sx?|css)$/i.test(path))) return false;
  const runtimeCall =
    /\bfetch\s*\(|\blisten\s*\(|\bsupertest\b|\bNestFactory\b|\bspawn(?:Sync)?\s*\(|\bexecFile(?:Sync)?\s*\(|\bfork\s*\(|\bcreateServer\s*\(/;
  const runtimeImport =
    /\bimport\s*\(\s*['"]\.|(?:\bfrom\s+|\brequire\s*\(\s*|\bimport\s+)['"]\.\.?\//;
  const code = text.replace(/(['"`])(?:\\.|(?!\1)[^\\])*?\1/g, "");
  return !runtimeCall.test(code) && !runtimeImport.test(text);
}

export function readsApplicationSource(text: string): boolean {
  if (/\bread(?:FileSync|File)\s*\(\s*['"`][^'"`]*\.(?:[cm]?[jt]sx?|css)['"`]/.test(text)) {
    return true;
  }
  if (!/\bread(?:FileSync|File)\s*\(/.test(text)) {
    return false;
  }
  const hasSourceExtension = /['"`][^'"`\r\n]*\.(?:tsx|jsx|mts|cts|ts|css)['"`]/.test(text);
  const hasSourceDir = /['"`](?:(?:\.\.?\/)|\$\{[^}]+\}\/)*(?:app|src|components|pages)(?:\/[^'"`\r\n]*)?['"`]/.test(text);
  const hasJoinedSource = /\b(?:join|resolve)\s*\([^)\r\n]*['"`](?:[^'"`\r\n]*\/)?(?:app|src|components|pages|[^'"`\r\n]*\.(?:[cm]?[jt]sx?|css))['"`]/.test(text);
  return hasSourceExtension || hasSourceDir || hasJoinedSource;
}

function stripNonDomHtml(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ");
}

function readHtmlAttr(attrs: string, name: string): string | undefined {
  const pattern = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+))`, "i");
  const match = pattern.exec(attrs);
  if (match === null) return undefined;
  return match[1] ?? match[2] ?? match[3] ?? "";
}

export function normalizeRenderedHtmlText(html: string): string {
  return stripNonDomHtml(html)
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function renderedHtmlControlProblems(route: string, html: string, hasClientHandler: boolean): string[] {
  if (hasClientHandler) return [];
  const cleaned = stripNonDomHtml(html);
  const formIds = new Set<string>();
  for (const match of cleaned.matchAll(/<form\b([^<>]*)>/gi)) {
    const id = (readHtmlAttr(match[1] ?? "", "id") ?? "").trim();
    if (id !== "") formIds.add(id);
  }
  const problems: string[] = [];
  let formDepth = 0;
  for (const match of cleaned.matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9-]*)(\s[^<>]*)?\/?>/g)) {
    const closing = match[1] === "/";
    const tag = (match[2] ?? "").toLowerCase();
    const attrs = match[3] ?? "";
    if (tag === "form") {
      formDepth = closing ? Math.max(0, formDepth - 1) : formDepth + 1;
      continue;
    }
    if (closing) continue;
    const formAttr = (readHtmlAttr(attrs, "form") ?? "").trim();
    const inForm = formDepth > 0 || (formAttr !== "" && formIds.has(formAttr));
    if (tag === "input" || tag === "select" || tag === "textarea") {
      const type = tag === "input" ? (readHtmlAttr(attrs, "type") ?? "text").trim().toLowerCase() : "";
      if (tag === "input" && type === "hidden") continue;
      if (!inForm) {
        problems.push(
          `Fix: ${route} renders a <${tag}> control outside a <form> on a server-rendered page. Wrap every interactive input, select, or textarea and its submit button inside a <form action="..." method="GET"> with a name attribute.`,
        );
        continue;
      }
      if (tag === "input" && ["submit", "button", "reset", "image"].includes(type)) continue;
      const name = (readHtmlAttr(attrs, "name") ?? "").trim();
      if (name === "") {
        problems.push(
          `Fix: ${route} renders a <${tag}> inside a <form> without a name attribute. Add a non-empty name="..." attribute so form submission sends the field value.`,
        );
      }
    } else if (tag === "button") {
      if (!inForm) {
        problems.push(
          `Fix: ${route} renders a <button> outside a <form> on a server-rendered page. Put submit buttons inside a <form>, use a link (<a href="...">) for navigation, or mark interactive client components with "use client".`,
        );
      }
    }
  }
  return [...new Set(problems)];
}

export function extractGetForms(
  route: string,
  html: string,
): readonly { action: string; fields: readonly { name: string; sampleValue: string }[] }[] {
  const cleaned = stripNonDomHtml(html);
  const forms: { action: string; fields: { name: string; sampleValue: string }[] }[] = [];
  for (const match of cleaned.matchAll(/<form\b([^<>]*)>([\s\S]*?)<\/form>/gi)) {
    const attrs = match[1] ?? "";
    const body = match[2] ?? "";
    const method = (readHtmlAttr(attrs, "method") ?? "GET").trim().toUpperCase();
    if (method !== "GET") continue;
    const action = (readHtmlAttr(attrs, "action") ?? "").trim() || route;
    const fields: { name: string; sampleValue: string }[] = [];
    const seenNames = new Set<string>();
    for (const ctrl of body.matchAll(/<(input|textarea)\b([^<>]*)>/gi)) {
      const ctrlTag = (ctrl[1] ?? "").toLowerCase();
      const ctrlAttrs = ctrl[2] ?? "";
      const type = ctrlTag === "input" ? (readHtmlAttr(ctrlAttrs, "type") ?? "text").trim().toLowerCase() : "";
      if (ctrlTag === "input" && ["hidden", "submit", "button", "reset", "image"].includes(type)) continue;
      const name = (readHtmlAttr(ctrlAttrs, "name") ?? "").trim();
      if (name === "" || seenNames.has(name)) continue;
      seenNames.add(name);
      fields.push({ name, sampleValue: type === "email" ? "sample@example.com" : "sample" });
    }
    for (const sel of body.matchAll(/<select\b([^<>]*)>([\s\S]*?)<\/select>/gi)) {
      const selAttrs = sel[1] ?? "";
      const selBody = sel[2] ?? "";
      const name = (readHtmlAttr(selAttrs, "name") ?? "").trim();
      if (name === "" || seenNames.has(name)) continue;
      seenNames.add(name);
      let sampleValue = "sample";
      for (const opt of selBody.matchAll(/<option\b([^<>]*)>/gi)) {
        const val = (readHtmlAttr(opt[1] ?? "", "value") ?? "").trim();
        if (val !== "") {
          sampleValue = val;
          break;
        }
      }
      fields.push({ name, sampleValue });
    }
    if (fields.length > 0) forms.push({ action, fields });
  }
  return forms;
}

export function extractSamePageQueryLinks(
  route: string,
  html: string,
  origin: string,
): readonly { key: string; links: readonly { href: string; url: string }[] }[] {
  const cleaned = stripNonDomHtml(html);
  const basePath = route.replace(/\/$/, "") || "/";
  const baseUrl = new URL(basePath, origin);
  const groups = new Map<string, { href: string; url: string }[]>();
  const seenUrls = new Set<string>();
  for (const match of cleaned.matchAll(/<a\b([^<>]*)>/gi)) {
    const raw = (readHtmlAttr(match[1] ?? "", "href") ?? "").trim();
    if (raw === "" || raw.startsWith("#") || /^(?:mailto:|tel:|javascript:)/i.test(raw)) continue;
    let resolved: URL;
    try {
      resolved = new URL(raw, baseUrl);
    } catch {
      continue;
    }
    if (resolved.origin !== baseUrl.origin || resolved.search === "") continue;
    const resolvedPath = resolved.pathname.replace(/\/$/, "") || "/";
    if (resolvedPath !== basePath) continue;
    if (seenUrls.has(resolved.href)) continue;
    seenUrls.add(resolved.href);
    const key = [...new Set([...resolved.searchParams.keys()])].sort().join(",");
    const list = groups.get(key) ?? [];
    if (list.length < 3) {
      list.push({ href: resolved.pathname + resolved.search, url: resolved.href });
      groups.set(key, list);
    }
  }
  return [...groups.entries()].map(([key, links]) => ({ key, links }));
}

export async function samePageQueryLinkProblems(
  route: string,
  baseHtml: string,
  origin: string,
  fetcher: (url: string) => Promise<{ status: number; body: string }>,
): Promise<string[]> {
  const groups = extractSamePageQueryLinks(route, baseHtml, origin);
  if (groups.length === 0) return [];
  const baseText = normalizeRenderedHtmlText(baseHtml);
  const problems: string[] = [];
  for (const group of groups) {
    let anyChanged = false;
    let hadError = false;
    for (const item of group.links) {
      const response = await fetcher(item.url);
      if (response.status >= 400) {
        problems.push(`Fix: ${route} links to ${item.href}, which returned HTTP ${response.status}.`);
        hadError = true;
        continue;
      }
      if (normalizeRenderedHtmlText(response.body) !== baseText) {
        anyChanged = true;
      }
    }
    if (!hadError && !anyChanged && group.links[0] !== undefined) {
      problems.push(
        `Fix: ${route} links to ${group.links[0].href}, but fetching it returns the same rendered page text as ${route}. Read searchParams on ${route} to render a distinct result, or point the link to the route that handles that query parameter.`,
      );
    }
  }
  return problems;
}

export function readsApplicationSourceProblem(rel: string): string {
  return 'Fix: ' + rel + ' reads application source files and checks their text. Remove every readFileSync or readFile call that reads app source, start the built app, fetch the page, and assert the rendered HTML.';
}

export function sourceGrepOnlyTestProblem(rel: string): string {
  return `Fix: ${rel} only reads source files and checks their text. Test real runtime behaviour instead: start the app or import its modules or route handlers, send a request with fetch, and assert the response status and body.`;
}

function generatedTestChanged(root: string, rel: string): boolean {
  const inside = spawnSync("git", ["-C", root, "rev-parse", "--is-inside-work-tree"], { encoding: "utf8" });
  if (inside.status !== 0 || String(inside.stdout).trim() !== "true") return true;
  const tracked = spawnSync("git", ["-C", root, "ls-files", "--error-unmatch", "--", rel], { encoding: "utf8" });
  if (tracked.status !== 0) return true;
  const bases = ["HEAD"];
  for (const ref of ["origin/main", "main"]) {
    const found = spawnSync("git", ["-C", root, "merge-base", ref, "HEAD"], { encoding: "utf8" });
    if (found.status === 0 && String(found.stdout).trim() !== "") {
      bases.push(String(found.stdout).trim());
      break;
    }
  }
  return bases.some((base) => {
    const before = spawnSync("git", ["-C", root, "show", `${base}:${rel}`], { encoding: "utf8" });
    if (before.status !== 0) return true;
    return String(before.stdout) !== readFileSync(join(root, rel), "utf8");
  });
}

export function generatedTestProblems(root: string): string[] {
  const files: string[] = [];
  walkFiles(root, files);
  const listed = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (listed.status === 0) {
    const visible = new Set(String(listed.stdout).split(String.fromCharCode(0)).filter(Boolean));
    const kept = files.filter((file) => visible.has(relative(root, file).split(String.fromCharCode(92)).join("/")));
    files.splice(0, files.length, ...kept);
  }
  const problems: string[] = [];
  const moduleType = packageUsesModuleType(root);
  const nextjs = isNextjsRepo(root);
  for (const path of files.sort()) {
    if (!isTestFile(root, path)) continue;
    if (!/\.(?:js|mjs|cjs|ts)$/i.test(path)) continue;
    const rel = relative(root, path).replaceAll("\\", "/");
    const text = readFileSync(path, "utf8");
    if (!NODE_TEST_IMPORT.test(text) && !/@playwright\/test/.test(text)) {
      problems.push(`Fix: ${rel} must import test helpers from node:test.`);
    }
    if (JEST_HOOK.test(text)) {
      problems.push(`Fix: ${rel} uses Jest beforeAll/afterAll. Use node:test before and after.`);
    }
    if (JEST_EXPECT.test(text)) {
      problems.push(`Fix: ${rel} uses Jest expect(...). Use node:assert/strict (assert.equal, assert.ok, assert.match).`);
    }
    if (HARDCODED_PORT.test(text)) {
      problems.push(`Fix: ${rel} hardcodes port 3000 or 8080. Bind listen(0) and read server.address().port.`);
    }
    if (nextjs && NESTED_BUILD_IN_TEST.test(text)) {
      problems.push(
        `Fix: ${rel} runs a nested build (npm run build / next build) inside a test file. Remove the build command from ${rel}; Trio builds once before running node --test so parallel test files do not race on .next/.`,
      );
    }
    if (nextjs && HARDCODED_PORT_3002.test(text)) {
      problems.push(
        `Fix: ${rel} hardcodes port 3002. Bind an ephemeral free port (listen(0)) in ${rel} so parallel test files do not collide.`,
      );
    }
    if (!moduleType && /\.js$/i.test(path) && ESM_IMPORT_FROM.test(text)) {
      problems.push(`Fix: ${rel} uses ESM import without "type": "module" in package.json; use CommonJS require(...) instead.`);
    }
    if (/\.(?:js|mjs|cjs)$/i.test(path) && /(?:require\(|from\s+)['"][^'"]*\/src\/[^'"]+\.ts['"]/.test(text)) {
      problems.push(`Fix: ${rel} must not load TypeScript source. Import compiled dist files or inspect contract files.`);
    }
    if (sourceGrepOnlyTest(text) && generatedTestChanged(root, rel)) {
      problems.push(sourceGrepOnlyTestProblem(rel));
    } else if (nextjs && readsApplicationSource(text) && generatedTestChanged(root, rel)) {
      problems.push(readsApplicationSourceProblem(rel));
    }
  }
  return problems;
}

function copyAddProblems(text: string): string[] {
  const problems: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = /^(COPY|ADD)(.*)$/i.exec(line);
    if (match === null) continue;
    const rest = (match[2] ?? "").trim();
    const tokens = rest === "" ? [] : rest.split(/\s+/);
    while (tokens[0] !== undefined && tokens[0].startsWith("--")) tokens.shift();
    if (tokens[0] !== undefined && tokens[0].startsWith("[")) continue;
    if (tokens.length < 2) {
      problems.push(
        `Fix: Dockerfile COPY/ADD instruction needs at least two space-separated paths, e.g. "COPY package.json ." or "COPY . .".`,
      );
    }
  }
  return problems;
}

export function productNameScanHint(name: string): string {
  return `Put ${name} in openapi.json (info.title), package.json (description or name), src/ controller or page text, or an HTML page title.`;
}

function productNameProblem(name: string): string {
  return `Fix: include the resolved product name ${name} in the product. ${productNameScanHint(name)}`;
}

function productNameScanFile(path: string): boolean {
  return /\.(?:html|js|mjs|cjs|css|md|json|ts|tsx|yml|yaml)$/i.test(path) || path.endsWith("Dockerfile");
}

export function productCharterProblems(root: string): string[] {
  const slots = readCharterSnapshot(root);
  if (slots.length === 0) return [];
  const files: string[] = [];
  walkFiles(root, files);
  const haystack = files
    .filter((path) => {
      const rel = relative(root, path).replaceAll("\\", "/");
      if (rel === ".trio/charter.json" || rel.startsWith(".trio/")) return false;
      return productNameScanFile(path);
    })
    .map((path) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return "";
      }
    })
    .join("\n")
    .toLowerCase();
  const problems: string[] = [];
  for (const slot of slots) {
    if (slot.title === "Product name" && !haystack.includes(slot.content.toLowerCase())) {
      problems.push(productNameProblem(slot.content));
    }
  }
  return problems;
}

export function productDockerfileProblems(root: string, dockerfilePath = "Dockerfile"): string[] {
  const path = join(root, dockerfilePath);
  if (!existsSync(path)) return [`Fix: ${dockerfilePath} is missing.`];
  const text = readFileSync(path, "utf8");
  const problems: string[] = [];
  if (!/^\s*FROM\s+\S+/m.test(text)) problems.push(`Fix: ${dockerfilePath} must contain FROM.`);
  if (!/^\s*(?:CMD|ENTRYPOINT)\s+/m.test(text)) problems.push(`Fix: ${dockerfilePath} must contain CMD or ENTRYPOINT.`);
  const user = /^\s*USER\s+(\S+)/im.exec(text)?.[1] ?? "";
  if (user === "" || /^(?:root|0)$/i.test(user)) {
    problems.push(`Fix: ${dockerfilePath} must switch to a non-root USER.`);
  }
  if (!/^\s*HEALTHCHECK\s+/im.test(text)) {
    problems.push(`Fix: ${dockerfilePath} must contain HEALTHCHECK.`);
  }
  problems.push(...copyAddProblems(text));
  return problems;
}

function dockerAvailable(): boolean {
  const result = spawnSync("docker", ["info"], { encoding: "utf8", timeout: 10_000 });
  return result.status === 0;
}

export function productCheckEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of Object.keys(env)) {
    if (key.startsWith("NODE_TEST_")) delete env[key];
  }
  delete env.PORT;
  delete env.HOST;
  if (env.GITHUB_ACTIONS === "true" && dockerAvailable()) {
    if (env.CI === undefined || env.CI === "") env.CI = "1";
  } else {
    delete env.CI;
  }
  return env;
}

function childEnv(): NodeJS.ProcessEnv {
  return productCheckEnv();
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("Fix: could not allocate an ephemeral port."));
        return;
      }
      const port = address.port;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
    server.on("error", reject);
  });
}

function startCommand(root: string): { bin: string; args: string[] } | undefined {
  const pkgPath = join(root, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: { start?: unknown } };
      if (typeof pkg.scripts?.start === "string" && pkg.scripts.start.trim() !== "") {
        return { bin: "npm", args: ["start"] };
      }
    } catch {
      return undefined;
    }
  }
  for (const file of ["server.js", "src/server.js", "index.js", "src/index.js"]) {
    if (existsSync(join(root, file))) return { bin: "node", args: [file] };
  }
  const apps = join(root, "apps");
  if (existsSync(join(root, "turbo.json")) && existsSync(apps)) {
    const names = readdirSync(apps).sort();
    const ordered = [...names.filter((name) => name === "web" || name.endsWith("-web")), ...names.filter((name) => name !== "web" && !name.endsWith("-web"))];
    for (const name of ordered) {
      const appPkg = join(apps, name, "package.json");
      if (!existsSync(appPkg)) continue;
      try {
        const pkg = JSON.parse(readFileSync(appPkg, "utf8")) as { scripts?: { start?: unknown } };
        if (typeof pkg.scripts?.start === "string" && pkg.scripts.start.trim() !== "") return { bin: "npm", args: ["--prefix", join(apps, name), "start"] };
      } catch {
        continue;
      }
    }
  }
  return undefined;
}

async function waitForHttp(url: string, timeoutMs: number, stopped: () => boolean = () => false): Promise<number> {
  const started = Date.now();
  let last = 0;
  while (Date.now() - started < timeoutMs && !stopped()) {
    try {
      const response = await fetch(url, { redirect: "manual" });
      last = response.status;
      if (response.status > 0) return response.status;
    } catch {
      last = 0;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return last;
}


async function healthJsonOk(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, { redirect: "manual" });
    if (response.status !== 200) return false;
    const body = (await response.json()) as { status?: unknown };
    return typeof body.status === "string" && body.status !== "";
  } catch {
    return false;
  }
}

async function bootOneProduct(root: string, label: string): Promise<{ ok: boolean; out: string }> {
  const command = startCommand(root);
  if (command === undefined) return { ok: false, out: `Fix: ${label} has no start script or server module to boot.` };
  const port = await freePort();
  const bootEnv: NodeJS.ProcessEnv = { ...childEnv(), PORT: String(port) };
  delete bootEnv.NODE_ENV;
  const child = spawn(command.bin, command.args, {
    cwd: root,
    env: bootEnv,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  const spawnState: { message?: string } = {};
  child.on("error", (error) => {
    spawnState.message = error.message;
  });
  const stop = (): void => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {
        return;
      }
    }
  };
  try {
    const home = await waitForHttp(`http://127.0.0.1:${port}/`, 30_000, () => spawnState.message !== undefined);
    if (spawnState.message !== undefined) {
      return { ok: false, out: `Fix: failed to start ${label}: ${spawnState.message}` };
    }
    const health = await waitForHttp(`http://127.0.0.1:${port}/health`, 5_000, () => spawnState.message !== undefined);
    const homeResponse = home === 0 ? undefined : await fetch(`http://127.0.0.1:${port}/`, { redirect: "manual" });
    const homeType = homeResponse?.headers.get("content-type") ?? "";
    const homeBody = homeResponse === undefined ? "" : await homeResponse.text();
    const htmlHome = home === 200 && (/text\/html/i.test(homeType) || /<!doctype html|<html[\s>]/i.test(homeBody));
    const jsonHealth = await healthJsonOk(port);
    if (!jsonHealth && !htmlHome) {
      return { ok: false, out: `Fix: ${label} live boot expected GET /health JSON with a status string, or HTTP 200 HTML on GET / for a web app. Got GET / ${home} and GET /health ${health}.` };
    }
    const webApp = label === "apps/web" || label.endsWith("-web") || label.endsWith("/web");
    if (htmlHome && webApp) {
      const icon = await fetch(`http://127.0.0.1:${port}/favicon.ico`, { redirect: "manual" });
      if (icon.status >= 400) {
        return { ok: false, out: "Fix: Serve HTTP 204 for GET /favicon.ico" };
      }
      if (!/<meta\s+name=["']viewport["']\s+content=["']width=device-width,\s*initial-scale=1["']/i.test(homeBody)) {
        return { ok: false, out: 'Fix: HTML products must include <meta name="viewport" content="width=device-width, initial-scale=1">.' };
      }
    }
    if (jsonHealth) return { ok: true, out: `${label}: GET /health HTTP 200 JSON` };
    if (!webApp) {
      return { ok: false, out: `Fix: ${label} is an API app and must expose GET /health JSON with a status string.` };
    }
    return { ok: true, out: `${label}: GET / HTTP 200 HTML` };
  } finally {
    stop();
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
        }
      }
    }
  }
}

export async function bootProductHttp(root: string): Promise<{ ok: boolean; out: string }> {
  const apps = affectedDeployableApps(root);
  if (apps.length > 0) {
    const outputs: string[] = [
      "Health rule: GET /health must return HTTP 200 JSON with a status string. A web app whose GET / returns HTTP 200 HTML may use that page when /health is missing. An API app must expose GET /health.",
    ];
    for (const app of apps) {
      const booted = await bootOneProduct(join(root, app.dir), app.dir);
      if (!booted.ok) return booted;
      outputs.push(booted.out);
    }
    return { ok: true, out: outputs.join("\n") };
  }
  const command = startCommand(root);
  if (command === undefined) return { ok: false, out: "Fix: no start script or server module is available to boot." };
  const port = await freePort();
  const bootEnv: NodeJS.ProcessEnv = { ...childEnv(), PORT: String(port) };
  delete bootEnv.NODE_ENV;
  const child = spawn(command.bin, command.args, {
    cwd: root,
    env: bootEnv,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  const spawnState: { message?: string } = {};
  child.on("error", (error) => {
    spawnState.message = error.message;
  });
  const stop = (): void => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {
        return;
      }
    }
  };
  try {
    const home = await waitForHttp(`http://127.0.0.1:${port}/`, 30_000, () => spawnState.message !== undefined);
    if (spawnState.message !== undefined) {
      return { ok: false, out: `Fix: failed to start product server: ${spawnState.message}` };
    }
    const health = await waitForHttp(`http://127.0.0.1:${port}/health`, 30_000, () => spawnState.message !== undefined);
    if (spawnState.message !== undefined) {
      return { ok: false, out: `Fix: failed to start product server: ${spawnState.message}` };
    }
    if (home !== 200 || health !== 200) {
      return { ok: false, out: `Fix: live boot expected HTTP 200 on GET / and GET /health, got ${home} and ${health}.` };
    }
    const homeResponse = await fetch(`http://127.0.0.1:${port}/`, { redirect: "manual" });
    const homeType = homeResponse.headers.get("content-type") ?? "";
    const homeBody = await homeResponse.text();
    const htmlHome = /text\/html/i.test(homeType) || /<!doctype html|<html[\s>]/i.test(homeBody);
    if (htmlHome) {
      const icon = await fetch(`http://127.0.0.1:${port}/favicon.ico`, { redirect: "manual" });
      if (icon.status >= 400) {
        return { ok: false, out: "Fix: Serve HTTP 204 for GET /favicon.ico" };
      }
      if (!/<meta\s+name=["']viewport["']\s+content=["']width=device-width,\s*initial-scale=1["']/i.test(homeBody)) {
        return { ok: false, out: 'Fix: HTML products must include <meta name="viewport" content="width=device-width, initial-scale=1">.' };
      }
    }
    try {
      const healthResponse = await fetch(`http://127.0.0.1:${port}/health`, { redirect: "manual" });
      const healthJson = (await healthResponse.json()) as { status?: unknown };
      if (typeof healthJson.status !== "string" || healthJson.status === "") {
        return { ok: false, out: "Fix: GET /health must return JSON with a status string." };
      }
    } catch {
      return { ok: false, out: "Fix: GET /health must return JSON with a status string." };
    }
    return { ok: true, out: `GET / HTTP 200\nGET /health HTTP 200` };
  } finally {
    stop();
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
        }
      }
    }
  }
}

const RECORDED_FONT_FINDING = 'if (/times new roman/i.test(look.font)) liveFail("Fix: " + target.route + " renders in the browser default font Times New Roman. Load app/globals.css with system-ui, -apple-system, sans-serif.");';

const FONT_EVIDENCE_BLOCK = `if (/times new roman/i.test(look.font)) {
            liveFail("Fix: " + target.route + " renders in the browser default font Times New Roman. Load app/globals.css with system-ui, -apple-system, sans-serif.");
            let resolvedFont = "";
            try {
              const session = await mobile.context().newCDPSession(mobile);
              await session.send("DOM.enable");
              await session.send("CSS.enable");
              const documentNode = await session.send("DOM.getDocument");
              const bodyNode = await session.send("DOM.querySelector", { nodeId: documentNode.root.nodeId, selector: "body" });
              const platformFonts = await session.send("CSS.getPlatformFontsForNode", { nodeId: bodyNode.nodeId });
              resolvedFont = (platformFonts.fonts || []).map((item) => item.familyName).filter(Boolean).join(", ");
              await session.detach();
            } catch {}
            let playwrightVersion = "";
            for (const candidate of ["node_modules/playwright/package.json", "node_modules/playwright-core/package.json", "node_modules/@playwright/test/package.json"]) {
              try {
                const version = JSON.parse(readFileSync(join(root, candidate), "utf8")).version;
                if (typeof version === "string" && version !== "") { playwrightVersion = version; break; }
              } catch {}
            }
            const executable = typeof playwright.chromium.executablePath === "function" ? playwright.chromium.executablePath() : "";
            liveFail("font evidence: computed " + look.font + "; resolved " + (resolvedFont === "" ? "none" : resolvedFont) + "; playwright " + (playwrightVersion === "" ? "unknown" : playwrightVersion) + "; chromium " + browser.version() + " " + executable + "; url " + mobile.url() + "; port " + String(port) + "; stylesheets " + (trioStylesheetRequests.length === 0 ? "none" : trioStylesheetRequests.join(" | ")));
          }`;

const FONT_STYLESHEET_LISTENER = `
        const trioStylesheetRequests = [];
        mobile.on("response", (seen) => {
          const url = seen.url();
          const kind = seen.request().resourceType();
          if (kind !== "stylesheet" && !/\\.css(?:\\?|$)/.test(url)) return;
          trioStylesheetRequests.push(url + " status " + String(seen.status()) + " content-type " + (seen.headers()["content-type"] || ""));
        });`;

export function withFontEvidence(script: string): string {
  if (script.includes("font evidence:") || !script.includes(RECORDED_FONT_FINDING)) return script;
  const pageLines = [
    "const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });",
    "const mobile = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();",
  ];
  const pageLine = pageLines.find((line) => script.includes(line));
  if (pageLine === undefined) return script;
  let next = script.replace(pageLine, pageLine + FONT_STYLESHEET_LISTENER);
  next = next.replace(RECORDED_FONT_FINDING, FONT_EVIDENCE_BLOCK);
  if (!next.includes('const TRIO_GATE_SHA256 = "')) return next;
  const body = next.replace(/const TRIO_GATE_SHA256 = "[0-9a-f]*";/, 'const TRIO_GATE_SHA256 = "";');
  const digest = createHash("sha256").update(body).digest("hex");
  return body.replace('const TRIO_GATE_SHA256 = "";', `const TRIO_GATE_SHA256 = "${digest}";`);
}

export function productGateScript(stack = "node"): string {
  return stampGateScript(
    productGateScriptBody(stack)
      .replace("/*TRIO_MONOREPO_APPS*/", () => monorepoAppsSource())
      .replace("/*TRIO_CONTRACT_ANALYSIS*/", () => contractAnalysisSource())
      .replace("/*TRIO_TURBOREPO_LAYOUT*/", () => (stack === "nextjs" || stack === "nestjs" ? turborepoLayoutSource() : ""))
      .replace("/*TRIO_PATH_OWNERSHIP*/", () => journeyLocationsSource() + "\n" + policySource() + "\n" + workflowSource() + "\n" + pathOwnershipSource() + "\n" + journeyMatchSource()),
  );
}

function monorepoAppsSource(): string {
  return inlineModule("monorepo-apps");
}

function contractAnalysisSource(): string {
  const sourceUrl = new URL("./contract-analysis.ts", import.meta.url);
  const compiled = !existsSync(sourceUrl);
  const source = readFileSync(compiled ? new URL("./contract-analysis.js", import.meta.url) : sourceUrl, "utf8");
  const js = compiled ? source : ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, removeComments: true } }).outputText;
  const body = js.replace(/^export\s+/gm, "").replace(/^import\s[^;]*;\s*$/gm, "");
  return "const { extractFrontendCalls, compareCalls, backendContract, backendCodeRoutes, readOpenApiDocument } = (() => {\n" + body + "\nreturn { extractFrontendCalls, compareCalls, backendContract, backendCodeRoutes, readOpenApiDocument };\n})();";
}

function turborepoLayoutSource(): string {
  const sourceUrl = new URL("./turborepo-layout.ts", import.meta.url);
  const compiled = !existsSync(sourceUrl);
  const source = readFileSync(compiled ? new URL("./turborepo-layout.js", import.meta.url) : sourceUrl, "utf8");
  const js = compiled ? source : ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, removeComments: true } }).outputText;
  const body = js.replace(/^export\s+/gm, "").replace(/^import\s[^;]*;\s*$/gm, "");
  return "const { TURBOREPO_LAYOUT, turborepoLayoutProblems } = (() => {\n" + body + "\nreturn { TURBOREPO_LAYOUT, turborepoLayoutProblems };\n})();";
}

function inlineModule(name: string): string {
  const sourceUrl = new URL("./" + name + ".ts", import.meta.url);
  const compiled = !existsSync(sourceUrl);
  const source = readFileSync(compiled ? new URL("./" + name + ".js", import.meta.url) : sourceUrl, "utf8");
  const js = compiled ? source : ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, removeComments: true } }).outputText;
  return js.replace(/^export\s+/gm, "").replace(/^import\s[^;]*;\s*$/gm, "");
}

function policySource(): string {
  return inlineModule("policy");
}

function workflowSource(): string {
  const sourceUrl = new URL("./product-gate.ts", import.meta.url);
  const compiled = !existsSync(sourceUrl);
  const source = readFileSync(compiled ? new URL("./product-gate.js", import.meta.url) : sourceUrl, "utf8");
  const js = compiled ? source : ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, removeComments: true } }).outputText;
  const from = js.search(/^function qualitySteps\(/m);
  const to = js.search(/^function writeIfDifferent\(/m);
  return js.slice(from, to).replace(/^export /gm, "");
}

function journeyMatchSource(): string {
  const sourceUrl = new URL("./journey-match.ts", import.meta.url);
  const compiled = !existsSync(sourceUrl);
  const source = readFileSync(compiled ? new URL("./journey-match.js", import.meta.url) : sourceUrl, "utf8");
  const js = compiled ? source : ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, removeComments: true } }).outputText;
  const body = js.replace(/^export\s+/gm, "").replace(/^import\s[^;]*;\s*$/gm, "");
  return "const { recordedMappingProblems, recordedBrowserApps, readRecordedCriterionIds } = (() => {\n" + body + "\nreturn { recordedMappingProblems, recordedBrowserApps, readRecordedCriterionIds };\n})();";
}

function pathOwnershipSource(): string {
  const sourceUrl = new URL("./path-ownership.ts", import.meta.url);
  const compiled = !existsSync(sourceUrl);
  const source = readFileSync(compiled ? new URL("./path-ownership.js", import.meta.url) : sourceUrl, "utf8");
  const js = compiled ? source : ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, removeComments: true } }).outputText;
  const body = js.replace(/^export\s+/gm, "").replace(/^import\s[^;]*;\s*$/gm, "");
  return "const { pathOwnershipProblems } = (() => {\n" + body + "\nreturn { pathOwnershipProblems };\n})();";
}

function stampGateScript(body: string): string {
  const digest = createHash("sha256").update(body).digest("hex");
  return body.replace('const TRIO_GATE_SHA256 = "";', `const TRIO_GATE_SHA256 = "${digest}";`);
}

function productGateScriptBody(stack = "node"): string {
  const adapter = resolveStackAdapter(stack);
  const viewports =
    adapter.id === "nextjs"
      ? "[{ width: 360, height: 800 }, { width: 390, height: 844 }, { width: 1280, height: 800 }]"
      : "[{ width: 390, height: 844 }, { width: 1280, height: 800 }]";
  const extras = adapter.gateExtras();
  const skipUnused = adapter.id === "nextjs" || adapter.id === "nestjs";
  return `import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";

/*TRIO_CONTRACT_ANALYSIS*/
/*TRIO_TURBOREPO_LAYOUT*/
/*TRIO_PATH_OWNERSHIP*/
/*TRIO_MONOREPO_APPS*/

const TRIO_GATE_SHA256 = "";

const SECRET = /(?:AKIA|ASIA)[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/;

function commentsIn(text) {
  const found = [];
  let i = 0;
  const n = text.length;
  const regexPrev = new Set(["", "=", "(", ":", ",", "[", "!", "&", "|", "?", "{", "}", ";", "~", "^", "%", "*", "+", "-", "<", ">"]);
  while (i < n) {
    const c = text[i];
    const d = text[i + 1];
    if (c === '"' || c === "'" || c === "\`") {
      const q = c;
      i += 1;
      while (i < n) {
        if (text[i] === "\\\\") {
          i += 2;
          continue;
        }
        if (text[i] === q) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (c === "/" && d === "/") {
      let j = i + 2;
      while (j < n && text[j] !== "\\n") j += 1;
      found.push(text.slice(i, j));
      i = j;
      continue;
    }
    if (c === "/" && d === "*") {
      let j = i + 2;
      while (j < n && !(text[j] === "*" && text[j + 1] === "/")) j += 1;
      found.push(text.slice(i, Math.min(n, j + 2)));
      i = j + 2;
      continue;
    }
    if (c === "/") {
      let k = i - 1;
      while (k >= 0 && (text[k] === " " || text[k] === "\\t" || text[k] === "\\n")) k -= 1;
      const prev = k >= 0 ? text[k] : "";
      if (regexPrev.has(prev)) {
        i += 1;
        let closed = false;
        while (i < n) {
          if (text[i] === "\\\\") {
            i += 2;
            continue;
          }
          if (text[i] === "[") {
            i += 1;
            while (i < n && text[i] !== "]") {
              if (text[i] === "\\\\") i += 1;
              i += 1;
            }
          }
          if (text[i] === "/") {
            i += 1;
            closed = true;
            break;
          }
          if (text[i] === "\\n") break;
          i += 1;
        }
        if (closed) {
          while (i < n && /[a-z]/i.test(text[i])) i += 1;
        }
        continue;
      }
    }
    i += 1;
  }
  return found;
}

function walk(dir, files) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    if (name.name === "node_modules" || name.name === ".git" || name.name === "dist" || name.name === ".next" || name.name === ".turbo" || name.name === "out") continue;
    const path = join(dir, name.name);
    if (name.isDirectory()) walk(path, files);
    else files.push(path);
  }
}

function commentAllowed(raw) {
  if (/https?:\\/\\//.test(raw)) return true;
  if (/SPDX-License-Identifier|\\bLicense\\b/.test(raw)) return true;
  if (/eslint-|@ts-|@tsx-|<reference|biome-ignore|v8 ignore|istanbul ignore/.test(raw)) return true;
  return false;
}

var trioNetworkMonitor = function (context, origin, report) {
  if (context.__trioNetworkMonitored) return context;
  Object.defineProperty(context, "__trioNetworkMonitored", { value: true });
  const inspect = (url, pageUrl) => {
    if (url.startsWith("data:") || url.startsWith("blob:")) return;
    let same = false;
    try { same = new URL(url).origin === origin; } catch {}
    if (!same) {
      let route = pageUrl || "";
      try { route = new URL(pageUrl).pathname; } catch {}
      report("Fix: browser request to " + url + (route ? " from " + route : "") + " is not same-origin with the app under test. Call the API on the server or through a route of the web app itself.");
    }
  };
  context.on("request", (request) => {
    let pageUrl = "";
    try { pageUrl = request.frame().url(); } catch {}
    inspect(request.url(), pageUrl);
  });
  const watchSockets = (page) => page.on("websocket", (socket) => inspect(socket.url(), page.url()));
  context.on("page", watchSockets);
  for (const page of context.pages()) watchSockets(page);
  return context;
};

function trioInstallJourneyNetworkMonitor() {
  const fs = require("node:fs");
  const Module = require("node:module");
  const origin = process.env.TRIO_NETWORK_ORIGIN;
  const log = process.env.TRIO_NETWORK_LOG;
  const ready = process.env.TRIO_NETWORK_READY;
  const record = (message) => fs.appendFileSync(log, message + String.fromCharCode(10));
  const patched = new WeakSet();
  const attach = (context) => {
    monitor(context, origin, record);
    fs.appendFileSync(ready, "context" + String.fromCharCode(10));
    return context;
  };
  const patchBrowser = (browser) => {
    const proto = Object.getPrototypeOf(browser);
    if (patched.has(proto)) return;
    patched.add(proto);
    const create = proto._innerNewContext;
    if (typeof create !== "function") throw new Error("Fix: Playwright network monitor could not attach to the browser context.");
    proto._innerNewContext = async function (...args) {
      return attach(await create.apply(this, args));
    };
  };
  const patch = (loaded) => {
    if (!loaded || !loaded.chromium) return;
    for (const name of ["chromium", "firefox", "webkit"]) {
      const type = loaded[name];
      if (!type) continue;
      const proto = Object.getPrototypeOf(type);
      if (!proto || patched.has(proto)) continue;
      patched.add(proto);
      for (const method of ["launch", "connect", "connectOverCDP"]) {
        if (typeof proto[method] !== "function") continue;
        const original = proto[method];
        proto[method] = async function (...args) {
          const browser = await original.apply(this, args);
          patchBrowser(browser);
          return browser;
        };
      }
      const persistent = proto.launchPersistentContext;
      if (typeof persistent === "function") {
        proto.launchPersistentContext = async function (...args) {
          return attach(await persistent.apply(this, args));
        };
      }
    }
  };
  if (process.env.TRIO_NETWORK_ACTIVE !== "1") return;
  const wanted = process.env.TRIO_NETWORK_PLAYWRIGHT;
  const originalLoad = Module._load;
  Module._load = function (...args) {
    const loaded = originalLoad.apply(this, args);
    const name = String(args[0] || "");
    if (name === wanted || name.includes("playwright")) patch(loaded);
    return loaded;
  };
  try {
    patch(require(wanted));
  } catch (error) {
    record("Fix: Playwright network monitor could not be loaded: " + String(error));
    throw error;
  }
}


const trioGatePlan = ["tests", "syntax", "comments", "dockerfiles", "gate-files", "lockfile", "ownership", "test-change", "typecheck", "lint", "build", "docker", "boot", "browser"];
const trioGateResults = new Map();
let trioGateCurrent = "tests";
function trioGateBegin(name) {
  trioGateCurrent = name;
}
function trioGateMark(name, status) {
  trioGateResults.set(name, status);
  trioGateCurrent = name;
}
function trioGateLogFile() {
  const dir = trioGitDirectory();
  if (dir === undefined) return "";
  return join(dir, "trio-gate-full.log");
}
function trioWriteGateLog(text) {
  const file = trioGateLogFile();
  if (file === "") return "";
  try {
    writeFileSync(file, text);
    return file;
  } catch {
    return "";
  }
}
function trioFailingItems(message) {
  const lines = String(message).split(/\\r?\\n/);
  const kept = [];
  const interesting = /not ok |✖|× |\\bFAIL\\b|Error:|error TS|Fix:|AssertionError|ELIFECYCLE|failed|\\berror\\b|Locator:/i;
  const located = /\\.(?:[cm]?[jt]sx?|css)(?::|\\()\\d+/;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (interesting.test(line) || (located.test(line) && !line.includes("✓"))) {
      kept.push(line.trimEnd());
      const next = lines[i + 1];
      if (next !== undefined && /^\\s+\\S/.test(next) && !interesting.test(next)) kept.push(next.trimEnd());
    }
  }
  const unique = [...new Set(kept.length > 0 ? kept : lines.map((line) => line.trimEnd()).filter(Boolean))];
  let text = unique.join(String.fromCharCode(10));
  if (text.length <= 1500) return text;
  const head = unique[0] ?? "";
  const budget = 1500 - head.length - 20;
  let rest = unique.slice(1).join(String.fromCharCode(10));
  if (rest.length > budget) rest = rest.slice(0, Math.max(0, budget)) + String.fromCharCode(10) + "…[truncated]…";
  return (head + String.fromCharCode(10) + rest).slice(0, 1500);
}
function trioGateSummary(failedStep, message) {
  const lines = ["trio-product-gate: summary"];
  let seenFailure = false;
  for (const name of trioGatePlan) {
    let status = trioGateResults.get(name);
    if (failedStep !== undefined && name === failedStep) status = "fail";
    if (status === undefined) status = seenFailure ? "not run" : "pass";
    if (status === "fail") seenFailure = true;
    lines.push(status + " " + name);
  }
  if (failedStep !== undefined) {
    lines.push("failing items:");
    lines.push(trioFailingItems(message));
    const file = trioWriteGateLog(String(message));
    if (file !== "") lines.push("full log: " + file);
  }
  return lines.join(String.fromCharCode(10));
}

function fail(message) {
  let text = String(message);
  if (typeof trioVisualProblems !== "undefined" && trioVisualProblems.length > 0 && !trioVisualProblems.some((problem) => text.includes(problem))) {
    text = text + String.fromCharCode(10) + [...new Set(trioVisualProblems)].join(String.fromCharCode(10));
    trioVisualProblems.length = 0;
  }
  console.error(trioGateSummary(trioGateCurrent, text));
  process.exit(1);
}


delete process.env.NODE_PATH;
const root = process.cwd();
function trioGitDirectory() {
  const marker = join(root, ".git");
  if (!existsSync(marker)) return undefined;
  if (statSync(marker).isDirectory()) return marker;
  const text = readFileSync(marker, "utf8").trim();
  const match = /^gitdir:\s*(.+)$/.exec(text);
  if (match === null) return undefined;
  const target = match[1];
  return target.startsWith("/") ? target : join(root, target);
}
function trioWorktreeHash() {
  const gitDir = trioGitDirectory();
  if (gitDir === undefined) return "";
  const index = join(gitDir, "trio-gate-index");
  rmSync(index, { force: true });
  const env = { ...process.env, GIT_INDEX_FILE: index };
  const added = spawnSync("git", ["add", "-A", "--", "."], { cwd: root, env, encoding: "utf8" });
  if (added.status !== 0) {
    rmSync(index, { force: true });
    return "";
  }
  const tree = spawnSync("git", ["write-tree"], { cwd: root, env, encoding: "utf8" });
  rmSync(index, { force: true });
  return tree.status === 0 ? String(tree.stdout || "").trim() : "";
}
function trioGateStampPath() {
  const gitDir = trioGitDirectory();
  return gitDir === undefined ? undefined : join(gitDir, "trio-gate-pass");
}
const trioBuilderSide = process.env.TRIO_EVALUATOR !== "1";
const trioStampAtStart = trioGateStampPath();
if (trioBuilderSide && trioStampAtStart !== undefined) rmSync(trioStampAtStart, { force: true });
const trioStaticProblems = [];


if (isGitRepo()) {
  const trioEarlyHead = gitOut(["rev-parse", "--verify", "HEAD"]);
  if (trioEarlyHead.status === 0) {
    const trioEarlyChanged = new Set();
    addGitNames(trioEarlyChanged, ["diff", "--name-only", "HEAD"]);
    addGitNames(trioEarlyChanged, ["diff", "--name-only", "--cached"]);
    addGitNames(trioEarlyChanged, ["ls-files", "--others", "--exclude-standard"]);
    const trioEarlyBase = resolveBaseRef();
    let trioEarlyCompared = false;
    if (trioEarlyBase !== "") {
      const trioEarlyMerge = gitOut(["merge-base", trioEarlyBase, "HEAD"]);
      if (trioEarlyMerge.status === 0) {
        const trioEarlyMergeBase = String(trioEarlyMerge.stdout).trim();
        const trioEarlyHeadSha = String(trioEarlyHead.stdout).trim();
        if (trioEarlyMergeBase !== "" && trioEarlyMergeBase !== trioEarlyHeadSha) {
          addGitNames(trioEarlyChanged, ["diff", "--name-only", trioEarlyMergeBase + "..HEAD"]);
          trioEarlyCompared = true;
        }
      }
    }
    if (!trioEarlyCompared && trioEarlyBase === "") {
      const trioEarlyParent = gitOut(["rev-parse", "--verify", "HEAD~1"]);
      if (trioEarlyParent.status === 0) addGitNames(trioEarlyChanged, ["diff", "--name-only", "HEAD~1..HEAD"]);
    }
    const trioEarlyProductDiff = [...trioEarlyChanged].filter((rel) => rel !== ".trio" && !rel.startsWith(".trio/") && rel !== ".trio-delivery" && !rel.startsWith(".trio-delivery/"));
    const trioEarlySourceChanged = trioEarlyProductDiff.some((rel) => isSourcePath(rel));
    const trioEarlyTestChanged = trioEarlyProductDiff.some((rel) => isTestPath(rel));
    const trioEarlyRefactor = [...trioEarlyChanged].some((rel) => {
      if (!rel.startsWith(".trio-delivery/") || !rel.endsWith(".json")) return false;
      try {
        return JSON.parse(readFileSync(join(root, rel), "utf8")).refactorOnly === true;
      } catch {
        return false;
      }
    });
    const trioEarlyOwnershipProblems = pathOwnershipProblems(root);
    trioStaticProblems.push(...trioEarlyOwnershipProblems);
    if (process.env.TRIO_REFACTOR_ONLY !== "1" && !trioEarlyRefactor && trioEarlySourceChanged && !trioEarlyTestChanged) {
      trioStaticProblems.push("Fix: product source changed without adding or updating an automated test under tests/.");
    }
  }
}

const trioAcceptanceDir = trioGitDirectory();
if (trioAcceptanceDir !== undefined) {
  const trioCriterionIds = readRecordedCriterionIds(trioAcceptanceDir);
  if (trioCriterionIds.length > 0) {
    const trioMappingProblems = recordedMappingProblems(root, trioAcceptanceDir);
    if (trioMappingProblems.length === 0 && recordedBrowserApps(root, trioAcceptanceDir).length === 0) {
      for (const trioCriterionId of trioCriterionIds) console.log("Excluded from journey proof: " + trioCriterionId + ". Reason: no browser app in delivery scope");
    }
    trioStaticProblems.push(...trioMappingProblems);
  }
}




if (trioStaticProblems.length > 0) fail([...new Set(trioStaticProblems)].join("\\n"));

{
  const earlyPkgPath = join(root, "package.json");
  if (existsSync(earlyPkgPath)) {
    try {
      const earlyPkg = JSON.parse(readFileSync(earlyPkgPath, "utf8"));
      if (earlyPkg.scripts && typeof earlyPkg.scripts.test === "string" && earlyPkg.scripts.test.trim() !== "") {
        const tested = spawnSync("npm", ["test"], { cwd: root, encoding: "utf8", env: process.env, timeout: 300000, maxBuffer: 64 * 1024 * 1024 });
        if (tested.status !== 0) {
          trioGateCurrent = "tests";
          fail("Fix: npm test failed.\\n" + String(tested.stdout || "") + String(tested.stderr || ""));
        }
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
}
trioGateMark("tests", "pass");
trioGateBegin("syntax");

const files = [];
walk(root, files);
{
  const listed = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (listed.status === 0) {
    const visible = new Set(String(listed.stdout).split(String.fromCharCode(0)).filter(Boolean));
    const kept = files.filter((file) => visible.has(relative(root, file).replaceAll(String.fromCharCode(92), "/")));
    files.splice(0, files.length, ...kept);
  }
}

for (const file of files) {
  if (!/\\.(?:js|mjs|cjs)$/i.test(file)) continue;
  const checked = spawnSync("node", ["--check", file], { encoding: "utf8" });
  if (checked.status !== 0) fail("Fix: " + relative(root, file) + " failed node --check.");
}

const commentProblems = [];
for (const file of files) {
  if (!/\\.(?:js|mjs|cjs|ts|tsx)$/i.test(file)) continue;
  const rel = relative(root, file).replaceAll("\\\\", "/");
  const text = readFileSync(file, "utf8");
  if (SECRET.test(text)) fail("Fix: " + rel + " contains a hardcoded secret.");
  if (rel === "next-env.d.ts" || rel.endsWith("/next-env.d.ts")) continue;
  const comments = commentsIn(text);
  let searchFrom = 0;
  for (const raw of comments) {
    const at = text.indexOf(raw, searchFrom);
    if (at >= 0) searchFrom = at + raw.length;
    if (!commentAllowed(raw)) {
      const line = at < 0 ? 1 : text.slice(0, at).split(String.fromCharCode(10)).length;
      const snippet = raw.replace(/\\s+/g, " ").trim().slice(0, 120);
      commentProblems.push("Fix: " + rel + ":" + line + " has a comment: " + snippet + ". Remove this comment. Only an external http:// or https:// URL may stay.");
    }
  }
}
trioGateMark("syntax", "pass");
trioGateBegin("comments");
if (commentProblems.length > 0) fail(commentProblems.join(String.fromCharCode(10)));

function checkDockerfileText(rel, text) {
  if (!/^\\s*FROM\\s+\\S+/m.test(text) || !/^\\s*(?:CMD|ENTRYPOINT)\\s+/m.test(text)) {
    fail("Fix: " + rel + " must contain FROM and CMD or ENTRYPOINT.");
  }
  const dockerUser = /^\\s*USER\\s+(\\S+)/im.exec(text)?.[1] ?? "";
  if (dockerUser === "" || /^(?:root|0)$/i.test(dockerUser)) fail("Fix: " + rel + " must switch to a non-root USER.");
  if (!/^\\s*HEALTHCHECK\\s+/im.test(text)) fail("Fix: " + rel + " must contain HEALTHCHECK.");
}

trioGateMark("comments", "pass");
trioGateBegin("dockerfiles");
const monorepoDeployables = deployableApps(root);
if (monorepoDeployables.length > 0) {
  for (const app of monorepoDeployables) {
    const appDocker = join(root, app.dockerfile);
    if (!existsSync(appDocker)) fail("Fix: " + app.dockerfile + " is missing. This repository is a Turborepo with apps/*. Put a Dockerfile in each deployable app, using turbo prune " + app.packageName + " --docker, and build it from the repository root with docker build -f " + app.dockerfile + " . Do not add a root Dockerfile.");
    const appDockerText = readFileSync(appDocker, "utf8");
    for (const dockerLine of appDockerText.split(String.fromCharCode(10))) {
      if (dockerLine.trim().startsWith('#')) continue;
      const words = dockerLine.trim().split(' ').map((word) => word.trim()).filter(Boolean);
      const turboAt = words.findIndex((word) => word === 'turbo' || word.startsWith('turbo@'));
      if (turboAt >= 0 && words[turboAt + 1] === 'prune' && words[turboAt + 2] && !words[turboAt + 2].includes('$')) {
        const target = words[turboAt + 2].replaceAll(String.fromCharCode(34), '').replaceAll(String.fromCharCode(39), '');
        if (target !== app.packageName) fail('Fix: ' + app.dockerfile + ' runs turbo prune ' + target + ', but ' + app.dir + '/package.json names the package ' + app.packageName + '. Use turbo prune ' + app.packageName + ' --docker.');
      }
    }
    checkDockerfileText(app.dockerfile, appDockerText);
    if (!/turbo\\s+prune\\s+/.test(appDockerText)) fail("Fix: " + app.dockerfile + " must use turbo prune " + app.packageName + " --docker, as in the Turborepo with-docker example.");
  }
} else {
  const docker = join(root, "Dockerfile");
  if (!existsSync(docker)) fail("Fix: Dockerfile is missing.");
  checkDockerfileText("Dockerfile", readFileSync(docker, "utf8"));
}

function gitOut(args) {
  return spawnSync("git", args, { cwd: root, encoding: "utf8" });
}

function isGitRepo() {
  const ran = gitOut(["rev-parse", "--is-inside-work-tree"]);
  return ran.status === 0 && String(ran.stdout).trim() === "true";
}

function isTestPath(rel) {
  return new RegExp("(?:^|/)(?:tests?|e2e)/").test(rel) || new RegExp("\\\\.(?:test|spec)\\\\.", "i").test(rel);
}

function isGatePath(rel) {
  return rel === "scripts/trio-product-gate.mjs" || rel.startsWith(".github/") || rel === "package.json";
}

function isSourcePath(rel) {
  if (isTestPath(rel) || isGatePath(rel)) return false;
  if (/\\.tsbuildinfo$/i.test(rel) || /(^|\\/)\\.next\\//.test(rel)) return false;
  return new RegExp("\\\\.(?:js|mjs|cjs|ts|tsx|html|css|json)$", "i").test(rel) || rel === "Dockerfile";
}

function addGitNames(changed, args) {
  const ran = gitOut(args);
  if (ran.status !== 0) return;
  for (const line of String(ran.stdout).split(/\\n/)) {
    const rel = line.trim().replaceAll("\\\\", "/");
    if (rel !== "") changed.add(rel);
  }
}

function resolveBaseRef() {
  const named = String(process.env.GITHUB_BASE_REF ?? "").trim();
  const candidates = [];
  if (named !== "") candidates.push("origin/" + named, named);
  candidates.push("origin/main", "main");
  for (const candidate of candidates) {
    const ran = gitOut(["rev-parse", "--verify", candidate]);
    if (ran.status === 0) return candidate;
  }
  return "";
}

function gitFileAt(ref, rel) {
  const ran = gitOut(["show", ref + ":" + rel]);
  return ran.status === 0 ? String(ran.stdout) : undefined;
}

function taskBaseRefs() {
  const refs = [];
  const head = gitOut(["rev-parse", "--verify", "HEAD"]);
  if (head.status === 0) refs.push("HEAD");
  const base = resolveBaseRef();
  if (base !== "") {
    const merge = gitOut(["merge-base", base, "HEAD"]);
    if (merge.status === 0 && String(merge.stdout).trim() !== "") refs.push(String(merge.stdout).trim());
  }
  return refs;
}

trioGateMark("dockerfiles", "pass");
trioGateBegin("gate-files");
const gateSelfPath = "scripts/trio-product-gate.mjs";
if (!existsSync(join(root, gateSelfPath))) fail("Fix: restore " + gateSelfPath + ". Do not delete the Trio gate file.");
const gateSelf = readFileSync(join(root, gateSelfPath), "utf8");
const gateSelfBody = gateSelf.replace(/const TRIO_GATE_SHA256 = "[0-9a-f]*";/, 'const TRIO_GATE_SHA256 = "";');
const gateSelfDigest = createHash("sha256").update(gateSelfBody).digest("hex");
if (gateSelfDigest !== TRIO_GATE_SHA256) {
  fail("Fix: restore " + gateSelfPath + ". The AI builder must not modify or delete the Trio gate file; Trio refreshes it itself.");
}

if (isGitRepo()) {
  const refs = taskBaseRefs();
  for (const workflow of [".github/workflows/trio-product-gate.yml", ".github/workflows/gate.yml"]) {
    const present = existsSync(join(root, workflow));
    const current = present ? readFileSync(join(root, workflow), "utf8") : undefined;
    for (const ref of refs) {
      const before = gitFileAt(ref, workflow);
      if (before === undefined) continue;
      if (!present) fail("Fix: restore " + workflow + ". Do not delete the Trio gate workflow.");
      if (current !== before && !String(current).includes("scripts/trio-product-gate.mjs") && !/npm run gate\\b/.test(String(current))) {
        fail("Fix: restore " + workflow + ". Do not modify the Trio gate workflow so that it stops running the product gate.");
      }
    }
  }
  const tracked = gitOut(["ls-files"]);
  for (const line of String(tracked.stdout || "").split("\\n")) {
    const rel = line.trim().replaceAll("\\\\", "/");
    if (rel === "") continue;
    if (/\\.tsbuildinfo$/i.test(rel) || /(^|\\/)\\.next\\//.test(rel)) {
      fail("Fix: " + rel + " is a committed build artefact. Remove it with git rm --cached and add *.tsbuildinfo and .next/ to .gitignore.");
    }
  }
if (isGitRepo()) {
  const deliveryHead = gitOut(["rev-parse", "--verify", "HEAD"]);
  if (deliveryHead.status === 0) {
    const deliveryChanged = new Set();
    addGitNames(deliveryChanged, ["diff", "--name-only", "HEAD"]);
    addGitNames(deliveryChanged, ["diff", "--name-only", "--cached"]);
    addGitNames(deliveryChanged, ["ls-files", "--others", "--exclude-standard"]);
    const deliveryHeadSha = String(deliveryHead.stdout).trim();
    let deliveryCompared = false;
    const deliveryBase = resolveBaseRef();
    if (deliveryBase !== "") {
      const deliveryMerge = gitOut(["merge-base", deliveryBase, "HEAD"]);
      if (deliveryMerge.status === 0) {
        const deliveryMergeBase = String(deliveryMerge.stdout).trim();
        if (deliveryMergeBase !== "" && deliveryMergeBase !== deliveryHeadSha) {
          addGitNames(deliveryChanged, ["diff", "--name-only", deliveryMergeBase + "..HEAD"]);
          deliveryCompared = true;
        }
      }
    }
    let deliveryJudge = true;
    if (!deliveryCompared && deliveryChanged.size === 0) {
      const deliveryBranch = String(gitOut(["rev-parse", "--abbrev-ref", "HEAD"]).stdout).trim();
      if (deliveryBranch !== "main" && deliveryBranch !== "master") addGitNames(deliveryChanged, ["diff", "--name-only", "HEAD~1..HEAD"]);
      else deliveryJudge = false;
    }
    const trioGitignoreOnly = () => {
      const ignoreLines = new Set(["node_modules", "node_modules/", "/node_modules", ".next/", "/.next/", "*.tsbuildinfo"]);
      const current = existsSync(join(root, ".gitignore")) ? readFileSync(join(root, ".gitignore"), "utf8") : "";
      let before = "";
      for (const candidate of [deliveryBase, "HEAD~1", "HEAD"]) {
        if (candidate === "") continue;
        const shown = gitFileAt(candidate, ".gitignore");
        if (shown !== undefined) {
          before = shown;
          break;
        }
      }
      const beforeLines = new Set(before.split(String.fromCharCode(10)).map((line) => line.trim()));
      const currentLines = new Set(current.split(String.fromCharCode(10)).map((line) => line.trim()));
      for (const line of beforeLines) if (line !== "" && !currentLines.has(line)) return false;
      for (const line of currentLines) {
        if (line === "" || beforeLines.has(line)) continue;
        if (!ignoreLines.has(line)) return false;
      }
      return true;
    };
    const deliveryProduct = [...deliveryChanged].filter((rel) => rel !== ".trio" && !rel.startsWith(".trio/") && rel !== ".trio-delivery" && !rel.startsWith(".trio-delivery/") && !(rel === ".gitignore" && trioGitignoreOnly()));
    if (deliveryJudge && deliveryProduct.length === 0) {
      fail("Fix: the builder produced no change. The delivery diff contains only .trio-delivery/ or .trio/ metadata and no product code or test changes. Implement the requested change in product code and tests before delivering.");
    }
  }
}

  const changedTests = new Set();
  addGitNames(changedTests, ["diff", "--name-only", "HEAD"]);
  addGitNames(changedTests, ["diff", "--name-only", "--cached"]);
  addGitNames(changedTests, ["ls-files", "--others", "--exclude-standard"]);
  const baseRef = resolveBaseRef();
  if (baseRef !== "") {
    const merge = gitOut(["merge-base", baseRef, "HEAD"]);
    if (merge.status === 0) {
      const mergeBase = String(merge.stdout).trim();
      const headSha = String(gitOut(["rev-parse", "--verify", "HEAD"]).stdout).trim();
      if (mergeBase !== "" && mergeBase !== headSha) addGitNames(changedTests, ["diff", "--name-only", mergeBase + "..HEAD"]);
    }
  }
  for (const rel of [...changedTests].sort()) {
    if (!isTestPath(rel) || !/(^|\\/)tests?\\//.test(rel) || !/\\.(?:js|mjs|cjs|ts)$/i.test(rel)) continue;
    if (!existsSync(join(root, rel))) continue;
    const text = readFileSync(join(root, rel), "utf8");
    if (!/\\breadFileSync\\s*\\(|\\breadFile\\s*\\(/.test(text)) continue;
    if (!/\\.includes\\s*\\(|\\.match\\s*\\(|\\.test\\s*\\(|\\.search\\s*\\(|\\bnew RegExp\\b/.test(text)) continue;
    const reads = [...text.matchAll(/\\bread(?:FileSync|File)\\s*\\(\\s*['"]([^'"$]+)['"]/g)].map((match) => match[1] || "");
    const readsSourceLiteral = reads.some((path) => /\\.(?:[cm]?[jt]sx?|css)$/i.test(path));
    const readsSourceIndirect =
      reads.length === 0 &&
      (/\\bread(?:FileSync|File)\\s*\\(\\s*['"\\x60][^'"\\x60]*\\.(?:[cm]?[jt]sx?|css)['"\\x60]/.test(text) ||
        /['"\\x60][^'"\\x60\\r\\n]*\\.(?:tsx|jsx|mts|cts|ts|css)['"\\x60]/.test(text) ||
        /['"\\x60](?:(?:\\.\\.?\\/)|\\$\\{[^}]+\\}\\/)*(?:app|src|components|pages|lib)(?:\\/[^'"\\x60\\r\\n]*)?['"\\x60]/.test(text) ||
        /\\b(?:join|resolve)\\s*\\([^)\\r\\n]*['"\\x60](?:[^'"\\x60\\r\\n]*\\/)?(?:app|src|components|pages|lib|[^'"\\x60\\r\\n]*\\.(?:[cm]?[jt]sx?|css))['"\\x60]/.test(text));
    if (${adapter.id === "nextjs" ? "!readsSourceLiteral && !readsSourceIndirect" : "reads.length === 0 || !reads.every((path) => /\\.(?:[cm]?[jt]sx?)$/i.test(path))"}) continue;
    const runtimeCall = /\\bfetch\\s*\\(|\\blisten\\s*\\(|\\bsupertest\\b|\\bNestFactory\\b|\\bspawn(?:Sync)?\\s*\\(|\\bexecFile(?:Sync)?\\s*\\(|\\bfork\\s*\\(|\\bcreateServer\\s*\\(/;
    const runtimeImport = /\\bimport\\s*\\(\\s*['"]\\.|(?:\\bfrom\\s+|\\brequire\\s*\\(\\s*|\\bimport\\s+)['"]\\.\\.?\\//;
    const code = text.replace(/(['"\\x60])(?:\\\\.|(?!\\1)[^\\\\])*?\\1/g, "");
    if (runtimeCall.test(code) || runtimeImport.test(text)) continue;
    fail("Fix: " + rel + " only reads source files and checks their text. Test real runtime behaviour instead: start the app or import its modules or route handlers, send a request with fetch, and assert the response status and body.");
  }
}

trioGateMark("gate-files", "pass");
trioGateBegin("lockfile");
if (existsSync(join(root, "pnpm-workspace.yaml"))) {
  if (!existsSync(join(root, "pnpm-lock.yaml"))) {
    fail("Fix: pnpm-lock.yaml is missing. Run pnpm install --lockfile-only and commit pnpm-lock.yaml.");
  }
  const lockCheck = spawnSync("pnpm", ["install", "--frozen-lockfile", "--lockfile-only", "--ignore-scripts"], { cwd: root, encoding: "utf8", timeout: 180000, env: { ...process.env, COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" } });
  if (lockCheck.error && lockCheck.error.code === "ENOENT") fail("Fix: pnpm is required to verify pnpm-lock.yaml. Enable the pinned pnpm with corepack enable.");
  if (lockCheck.status !== 0) {
    fail("Fix: pnpm-lock.yaml is out of date with the package.json files. Run pnpm install --lockfile-only and commit pnpm-lock.yaml.\\n" + String(lockCheck.stdout || "") + String(lockCheck.stderr || ""));
  }
}

if (isGitRepo()) {
  const head = gitOut(["rev-parse", "--verify", "HEAD"]);
  if (head.status === 0) {
    const changed = new Set();
    addGitNames(changed, ["diff", "--name-only", "HEAD"]);
    addGitNames(changed, ["diff", "--name-only", "--cached"]);
    addGitNames(changed, ["ls-files", "--others", "--exclude-standard"]);
    const base = resolveBaseRef();
    let compared = false;
    if (base !== "") {
      const merge = gitOut(["merge-base", base, "HEAD"]);
      if (merge.status === 0) {
        const mergeBase = String(merge.stdout).trim();
        const headSha = String(head.stdout).trim();
        if (mergeBase !== "" && mergeBase !== headSha) {
          addGitNames(changed, ["diff", "--name-only", mergeBase + "..HEAD"]);
          compared = true;
        }
      }
    }
    if (!compared && base === "") {
      const parent = gitOut(["rev-parse", "--verify", "HEAD~1"]);
      if (parent.status === 0) addGitNames(changed, ["diff", "--name-only", "HEAD~1..HEAD"]);
    }
    const productDiff = [...changed].filter((rel) => rel !== ".trio" && !rel.startsWith(".trio/") && rel !== ".trio-delivery" && !rel.startsWith(".trio-delivery/"));
    const sourceChanged = productDiff.some((rel) => isSourcePath(rel));
    const testChanged = productDiff.some((rel) => isTestPath(rel));
    trioGateMark("lockfile", "pass");
    trioGateBegin("ownership");
    const ownershipProblems = pathOwnershipProblems(root);
    if (ownershipProblems.length > 0) fail(ownershipProblems.join("\\n"));
    trioGateMark("ownership", "pass");
    trioGateBegin("test-change");
    const recordedRefactor = [...changed].some((rel) => {
      if (!rel.startsWith(".trio-delivery/") || !rel.endsWith(".json")) return false;
      try {
        return JSON.parse(readFileSync(join(root, rel), "utf8")).refactorOnly === true;
      } catch {
        return false;
      }
    });
    if (process.env.TRIO_REFACTOR_ONLY !== "1" && !recordedRefactor && sourceChanged && !testChanged) {
      fail("Fix: product source changed without adding or updating an automated test under tests/.");
    }
  }
}


{
  const siblingPath = join(root, ".trio/sibling-contracts.json");
  if (existsSync(siblingPath)) {
    let sibling;
    try {
      sibling = JSON.parse(readFileSync(siblingPath, "utf8"));
    } catch {
      sibling = undefined;
    }
    if (sibling !== undefined && sibling !== null && typeof sibling === "object") {
      const problems = [];
      const backends = Array.isArray(sibling.backends) ? sibling.backends : [];
      const frontends = Array.isArray(sibling.frontends) ? sibling.frontends : [];
      if (backends.length > 0) {
        const ownCalls = extractFrontendCalls(root);
        for (const backend of backends) {
          const routes = Array.isArray(backend.routes) ? backend.routes : backendContract(backend.openapi, []);
          problems.push(...compareCalls(backend.name, routes, "this frontend", ownCalls));
        }
      }
      if (frontends.length > 0) {
        const routes = backendContract(readOpenApiDocument(root), backendCodeRoutes(root));
        for (const frontend of frontends) problems.push(...compareCalls("this backend", routes, frontend.name, Array.isArray(frontend.calls) ? frontend.calls : []));
      }
      if (problems.length > 0) fail([...new Set(problems)].join(String.fromCharCode(10)));
    }
  }
}

function exportedNames(text) {
  const names = new Set();
  for (const match of text.matchAll(/\\bexports\\.([A-Za-z_$][\\w$]*)\\s*=/g)) names.add(match[1]);
  const block = /module\\.exports\\s*=\\s*\\{([^}]+)\\}/.exec(text);
  if (block !== null) {
    for (const part of block[1].split(",")) {
      const name = part.trim().split(":")[0]?.trim();
      if (name && /^[A-Za-z_$][\\w$]*$/.test(name)) names.add(name);
    }
  }
  for (const match of text.matchAll(/\\bexport\\s+(?:async\\s+)?(?:function|class|const|let|var)\\s+([A-Za-z_$][\\w$]*)/g)) names.add(match[1]);
  const named = /\\bexport\\s*\\{([^}]+)\\}/.exec(text);
  if (named !== null) {
    for (const part of named[1].split(",")) {
      const name = part.trim().split(/\\s+as\\s+/).at(-1)?.trim();
      if (name && /^[A-Za-z_$][\\w$]*$/.test(name)) names.add(name);
    }
  }
  return [...names];
}

const texts = new Map();
for (const file of files) {
  if (!/\\.(?:js|mjs|cjs|ts|tsx)$/i.test(file)) continue;
  texts.set(file, readFileSync(file, "utf8"));
}
if (!${skipUnused ? "true" : "false"}) {
for (const [file, text] of texts) {
  const rel = relative(root, file).replaceAll("\\\\", "/");
  if (isTestPath(rel) || rel === "scripts/trio-product-gate.mjs") continue;
  for (const name of exportedNames(text)) {
    if (name === "start") continue;
    let used = false;
    for (const [other, body] of texts) {
      if (other === file) continue;
      if (new RegExp("\\\\b" + name + "\\\\b").test(body)) {
        used = true;
        break;
      }
    }
    if (!used) fail("Fix: " + rel + " exports unused " + name + ".");
  }
  const declared = [...text.matchAll(/\\bfunction\\s+([A-Za-z_$][\\w$]*)\\s*\\(/g)].map((match) => match[1]);
  for (const name of declared) {
    if (name === "start") continue;
    const hits = text.match(new RegExp("\\\\b" + name + "\\\\b", "g")) ?? [];
    if (hits.length < 2) fail("Fix: " + rel + " has unused function " + name + ".");
  }
}
}

for (const file of files) {
  if (!/\\.html$/i.test(file)) continue;
  const text = readFileSync(file, "utf8");
  if (!/<!doctype html|<html[\\s>]/i.test(text)) continue;
  if (!/<meta\\s+name=["']viewport["']\\s+content=["']width=device-width,\\s*initial-scale=1["']/i.test(text)) {
    fail("Fix: " + relative(root, file) + " is missing the mobile viewport meta tag.");
  }
}

const charterPath = join(root, ".trio/charter.json");
if (existsSync(charterPath)) {
  let slots = [];
  try {
    const parsed = JSON.parse(readFileSync(charterPath, "utf8"));
    slots = Array.isArray(parsed.slots) ? parsed.slots : [];
  } catch {
    slots = [];
  }
  const haystack = files.filter((file) => {
    const rel = relative(root, file).replaceAll("\\\\", "/");
    return rel !== ".trio/charter.json" && !rel.startsWith(".trio/");
  }).map((file) => {
    try {
      return readFileSync(file, "utf8");
    } catch {
      return "";
    }
  }).join("\\n").toLowerCase();
  for (const slot of slots) {
    if (!slot || typeof slot.content !== "string" || slot.content.trim() === "" || /^(unset|deferred|placeholder|todo|tbd|unconfigured)$/i.test(slot.content.trim())) continue;
    if (slot.title === "Product name" && !haystack.includes(slot.content.toLowerCase())) {
      fail("Fix: include the resolved product name " + slot.content + " in the product. Put " + slot.content + " in openapi.json (info.title), package.json (description or name), src/ controller or page text, or an HTML page title.");
    }
  }
}

var trioVisualProblems = [];

const hasNextConfigIn = (dir) =>
  existsSync(join(dir, "next.config.js")) || existsSync(join(dir, "next.config.mjs")) || existsSync(join(dir, "next.config.ts"));
const trioNextAppDirs = [];
if (existsSync(join(root, "app")) && hasNextConfigIn(root)) {
  trioNextAppDirs.push(root);
}
if (existsSync(join(root, "apps"))) {
  for (const appEntry of readdirSync(join(root, "apps"), { withFileTypes: true })) {
    if (!appEntry.isDirectory()) continue;
    const appDir = join(root, "apps", appEntry.name);
    if (existsSync(join(appDir, "app")) && hasNextConfigIn(appDir)) {
      trioNextAppDirs.push(appDir);
    }
  }
}

if (trioNextAppDirs.length > 0) {
  var trioPageRoutes = [];
  var trioRouteHandlers = new Set();
  var trioDynamicPrefixes = [];
  const visualFail = (message) => { trioVisualProblems.push(message); };
  const collectPages = (dir, parts, dynamic) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith("_") || entry.name.startsWith("@")) continue;
        const group = entry.name.startsWith("(") && entry.name.endsWith(")");
        const nextDynamic = dynamic || entry.name.startsWith("[");
        if (!dynamic && entry.name.startsWith("[")) {
          trioDynamicPrefixes.push(parts.length === 0 ? "/" : "/" + parts.join("/") + "/");
        }
        collectPages(path, group ? parts : [...parts, entry.name], nextDynamic);
        continue;
      }
      if (!dynamic && /^page\\.(?:tsx|jsx|ts|js)$/.test(entry.name)) {
        trioPageRoutes.push({ route: parts.length === 0 ? "/" : "/" + parts.join("/"), file: path });
      }
      if (!dynamic && /^route\\.(?:tsx|jsx|ts|js)$/.test(entry.name)) {
        trioRouteHandlers.add(parts.length === 0 ? "/" : "/" + parts.join("/"));
      }
    }
  };
  for (const appDir of trioNextAppDirs) {
    collectPages(join(appDir, "app"), [], false);
  }
  trioPageRoutes.sort((a, b) => a.route.localeCompare(b.route));
  const trioPageRouteSet = new Set(trioPageRoutes.map((page) => page.route));
  const layoutCandidates = trioNextAppDirs.flatMap((appDir) => [
    join(appDir, "app/layout.tsx"),
    join(appDir, "app/layout.jsx"),
  ]);
  const layoutPath = layoutCandidates.find((path) => existsSync(path));
  const layoutText = layoutPath === undefined ? "" : readFileSync(layoutPath, "utf8");
  const cssImport = /import\\s+["'][^"']+\\.css["']/;
  const cssImported = cssImport.test(layoutText) || files.some((file) => /\\.(?:tsx|jsx)$/i.test(file) && cssImport.test(readFileSync(file, "utf8")));
  if (!cssImported) visualFail("Fix: no stylesheet is loaded. Add app/globals.css with semantic design tokens and import ./globals.css from app/layout.tsx.");
  const extractSharedHrefs = (text) => {
    const found = new Set();
    for (const block of [...text.matchAll(/<header[\\s>][\\s\\S]*?<\\/header>/g), ...text.matchAll(/<nav[\\s>][\\s\\S]*?<\\/nav>/g)]) {
      for (const href of block[0].matchAll(/href\\s*=\\s*\\{?\\s*["'\\x60]([^"'\\x60]*)["'\\x60]/g)) {
        const raw = (href[1] ?? "").trim();
        if (raw === "" || raw.startsWith("#") || raw.startsWith("http:") || raw.startsWith("https:") || raw.startsWith("mailto:") || raw.startsWith("tel:")) continue;
        const clean = raw.split(/[?#]/)[0].replace(/\\/$/, "") || "/";
        found.add(clean);
      }
    }
    return found;
  };
  const navHrefs = new Set();
  for (const file of files) {
    if (!/\\.(?:tsx|jsx)$/i.test(file)) continue;
    for (const href of extractSharedHrefs(readFileSync(file, "utf8"))) navHrefs.add(href);
  }
  for (const file of files) {
    const rel = relative(root, file).replaceAll("\\\\", "/");
    if (!/(?:^|\\/)app\\/[^/]+\\/nav\\.(?:ts|tsx|js|mjs)$/.test(rel)) continue;
    for (const href of readFileSync(file, "utf8").matchAll(/href\\s*:\\s*["'\\x60]([^"'\\x60]*)["'\\x60]/g)) {
      const raw = (href[1] ?? "").trim();
      if (raw === "" || raw.startsWith("#") || /^[a-z]+:/i.test(raw)) continue;
      navHrefs.add(raw.split(/[?#]/)[0].replace(/\\/$/, "") || "/");
    }
  }
  const layoutNavHrefs = extractSharedHrefs(layoutText);
  const coveredByDynamic = (route) => trioDynamicPrefixes.some((prefix) => route.startsWith(prefix));
  for (const href of layoutNavHrefs) {
    if (!href.startsWith("/") || href.startsWith("//") || href.startsWith("/api/")) continue;
    if (trioRouteHandlers.has(href) && !trioPageRouteSet.has(href)) {
      visualFail("Fix: shared navigation in app/layout.tsx links to " + href + " which is a JSON route handler (app" + href + "/route.ts) instead of a UI page. Move API handlers to app/api" + href + "/route.ts and create app" + href + "/page.tsx.");
    } else if (!trioPageRouteSet.has(href) && !coveredByDynamic(href)) {
      visualFail("Fix: shared navigation in app/layout.tsx links to " + href + " which has no page. Create app" + (href === "/" ? "" : href) + "/page.tsx or update the link in app/layout.tsx.");
    }
  }
  const homePage = trioPageRoutes.find((page) => page.route === "/");
  if (homePage !== undefined && trioPageRoutes.length > 1) {
    const homeText = readFileSync(homePage.file, "utf8");
    if (/Add item/.test(homeText) && /<h1[^>]*>\\s*Items\\s*<\\/h1>/.test(homeText)) {
      visualFail("Fix: the home page is still the untouched Items starter (Items heading with Add item) while product pages exist. Replace app/page.tsx with the product landing page.");
    }
  }
}

const tla = files.filter((file) => file.endsWith(".tla"));
for (const file of tla) {
  const text = readFileSync(file, "utf8");
  if (!/----\\s*MODULE\\s+/.test(text)) fail("Fix: " + relative(root, file) + " is not a TLA+ module.");
}

function stubScript(script) {
  return /process\\.exit\\(\\s*0\\s*\\)/.test(script) || /process\\.exit\\(\\s*0\\s*,/.test(script);
}

function resolveTsc() {
  const candidates = [join(root, "node_modules/typescript/bin/tsc")];
  return candidates.find((path) => existsSync(path));
}

trioGateBegin("typecheck");
const pkgPath = join(root, "package.json");
let scripts = {};
if (existsSync(pkgPath)) {
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    scripts = pkg.scripts || {};
  } catch {
    fail("Fix: package.json is not valid JSON.");
  }
}
for (const name of ["typecheck", "lint", "build"]) {
  if (typeof scripts[name] === "string" && stubScript(scripts[name])) {
    fail("Fix: " + name + " must run a real check, not a no-op stub.");
  }
}

${extras}
if (existsSync(join(root, "tsconfig.json"))) {
  const nextBin = join(root, "node_modules/next/dist/bin/next");
  if (existsSync(nextBin) && (existsSync(join(root, "next.config.js")) || existsSync(join(root, "next.config.mjs")) || existsSync(join(root, "next.config.ts")))) {
    spawnSync(process.execPath, [nextBin, "typegen"], { cwd: root, encoding: "utf8", env: process.env, timeout: 120000 });
  }
  const tsc = resolveTsc();
  if (tsc === undefined) fail("Fix: TypeScript is required for typecheck.");
  const typed = spawnSync(process.execPath, [tsc, "--noEmit", "-p", "tsconfig.json"], { cwd: root, encoding: "utf8", env: process.env });
  if (typed.status !== 0) fail("Fix: tsc --noEmit failed.\\n" + String(typed.stdout || "") + String(typed.stderr || ""));
}
const checkEnv = { ...process.env };
delete checkEnv.NODE_ENV;
for (const name of ["typecheck", "lint", "build"]) {
  trioGateBegin(name);
  if (typeof scripts[name] === "string" && scripts[name].trim() !== "") {
    const turboTask = existsSync(join(root, "turbo.json")) && /\\bturbo\\b/.test(scripts[name]) && existsSync(join(root, "node_modules", ".bin", "turbo"));
    const ran = turboTask
      ? spawnSync(join(root, "node_modules", ".bin", "turbo"), turboCanUseAffected(root) ? ["run", name, "--affected"] : ["run", name], { cwd: root, encoding: "utf8", env: checkEnv, timeout: 180000 })
      : spawnSync("npm", ["run", name], { cwd: root, encoding: "utf8", env: checkEnv, timeout: 180000 });
    if (turboTask) console.log("trio-product-gate: turbo run " + name + (turboCanUseAffected(root) ? " --affected" : ""));
    if (ran.status !== 0) fail("Fix: npm run " + name + " failed.\\n" + String(ran.stdout || "") + String(ran.stderr || ""));
  }
  trioGateMark(name, "pass");
}

trioGateMark("build", "pass");
trioGateBegin("docker");
const requireDocker = process.env.CI === "true" || process.env.CI === "1" || process.argv.includes("--require-docker");
const dockerInfo = spawnSync("docker", ["info"], { encoding: "utf8" });
const dockerReady = dockerInfo.status === 0;
if (!dockerReady) {
  if (requireDocker) fail("Fix: Docker is required for the container build check.");
} else {
  const dockerApps = affectedDeployableApps(root);
  if (dockerApps.length > 0) {
    for (const app of dockerApps) {
      const tag = "trio-product-gate:" + Date.now() + "-" + app.packageName.replace(/[^a-z0-9_.-]/gi, "-");
      const built = spawnSync("docker", ["build", "-f", app.dockerfile, "-t", tag, "."], { cwd: root, encoding: "utf8", timeout: 300000 });
      if (built.status !== 0) fail("Fix: docker build -f " + app.dockerfile + " failed.\\n" + String(built.stdout || "") + String(built.stderr || ""));
      spawnSync("docker", ["rmi", "-f", tag], { encoding: "utf8" });
    }
  } else {
    const tag = "trio-product-gate:" + Date.now();
    const built = spawnSync("docker", ["build", "-t", tag, "."], { cwd: root, encoding: "utf8", timeout: 300000 });
    if (built.status !== 0) fail("Fix: docker build failed.\\n" + String(built.stdout || "") + String(built.stderr || ""));
    spawnSync("docker", ["rmi", "-f", tag], { encoding: "utf8" });
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : 0;
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

async function waitFor(url) {
  const started = Date.now();
  while (Date.now() - started < 30000) {
    try {
      const response = await fetch(url);
      if (response.status === 200) return 200;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return 0;
}

async function waitForApp(base) {
  const started = Date.now();
  let homeAt = 0;
  while (Date.now() < (homeAt === 0 ? started + 60000 : homeAt + 30000)) {
    let home = 0;
    try {
      const page = await fetch(base + "/");
      home = page.status;
      const body = await page.text();
      if (home === 200 && (/text\\/html/i.test(page.headers.get("content-type") ?? "") || /<!doctype html|<html[\\s>]/i.test(body))) return { html: true, json: false };
      if (home === 200 && homeAt === 0) homeAt = Date.now();
    } catch {}
    try {
      const health = await fetch(base + "/health");
      const homeSettled = home === 200 || (home >= 400 && home < 500) || Date.now() - started >= 30000;
      if (health.status === 200 && homeSettled) {
        const body = await health.json();
        if (typeof body.status === "string" && body.status !== "") return { html: false, json: true };
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return { html: false, json: false };
}

const port = await freePort();
let liveRoot = root;
trioGateMark("docker", "pass");
trioGateBegin("boot");
const bootApps = affectedDeployableApps(root);
const healthRule = "Health rule: GET /health must return HTTP 200 JSON with a status string. A web app whose GET / returns HTTP 200 HTML may use that page when /health is missing. An API app must expose GET /health.";
if (bootApps.length > 0) {
  console.log("trio-product-gate: " + healthRule);
  const ordered = [...bootApps.filter((app) => app.dir === "apps/web" || app.dir.endsWith("-web")), ...bootApps.filter((app) => app.dir !== "apps/web" && !app.dir.endsWith("-web"))];
  const primary = ordered[0];
  if (primary === undefined) fail("Fix: no deployable app is available to boot.");
  liveRoot = join(root, primary.dir);
  const primaryPkg = JSON.parse(readFileSync(join(liveRoot, "package.json"), "utf8"));
  if (!primaryPkg.scripts || typeof primaryPkg.scripts.start !== "string" || primaryPkg.scripts.start.trim() === "") {
    fail("Fix: " + primary.dir + " has no start script.");
  }
} else {
  try {
    const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    if (!rootPkg.scripts || typeof rootPkg.scripts.start !== "string" || rootPkg.scripts.start.trim() === "") {
      if (existsSync(join(root, "turbo.json")) && existsSync(join(root, "apps"))) {
        const names = readdirSync(join(root, "apps")).sort();
        const ordered = [...names.filter((name) => name === "web" || name.endsWith("-web")), ...names.filter((name) => name !== "web" && !name.endsWith("-web"))];
        for (const name of ordered) {
          const appPkg = join(root, "apps", name, "package.json");
          if (!existsSync(appPkg)) continue;
          const app = JSON.parse(readFileSync(appPkg, "utf8"));
          if (app.scripts && typeof app.scripts.start === "string" && app.scripts.start.trim() !== "") {
            liveRoot = join(root, "apps", name);
            break;
          }
        }
      }
    }
  } catch {}
}
const child = spawn("npm", ["start"], {
  cwd: liveRoot,
  env: { ...process.env, PORT: String(port) },
  stdio: "ignore",
  detached: true,
});
try {
  let primaryHtml = false;
  if (bootApps.length > 0) {
    const booted = await waitForApp("http://127.0.0.1:" + port);
    primaryHtml = booted.html;
    if (!booted.json && !booted.html) fail("Fix: live boot expected GET /health JSON with a status string, or HTTP 200 HTML on GET / for a web app. " + healthRule);
  } else {
    const home = await waitFor("http://127.0.0.1:" + port + "/");
    const health = await waitFor("http://127.0.0.1:" + port + "/health");
    if (home !== 200 || health !== 200) fail("Fix: live boot expected HTTP 200 on GET / and GET /health.");
  }
  const homeResponse = await fetch("http://127.0.0.1:" + port + "/");
  const homeType = homeResponse.headers.get("content-type") ?? "";
  const homeBody = await homeResponse.text();
  const htmlHome = /text\\/html/i.test(homeType) || /<!doctype html|<html[\\s>]/i.test(homeBody);
  if (htmlHome && !/<meta\\s+name=["']viewport["']\\s+content=["']width=device-width,\\s*initial-scale=1["']/i.test(homeBody)) {
    fail("Fix: HTML products must include the mobile viewport meta tag.");
  }
  const stripNonDom = (html) =>
    html
      .replace(/<script\\b[^>]*>[\\s\\S]*?<\\/script>/gi, " ")
      .replace(/<style\\b[^>]*>[\\s\\S]*?<\\/style>/gi, " ")
      .replace(/<noscript\\b[^>]*>[\\s\\S]*?<\\/noscript>/gi, " ")
      .replace(/<template\\b[^>]*>[\\s\\S]*?<\\/template>/gi, " ")
      .replace(/<!--[\\s\\S]*?-->/g, " ");
  const normalizeText = (html) => stripNonDom(html).replace(/<[^>]+>/g, " ").replace(/\\s+/g, " ").trim();
  const readAttr = (attrs, name) => {
    const wanted = name.toLowerCase();
    for (const match of attrs.matchAll(/([a-zA-Z0-9_-]+)\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\\x60]+))/g)) {
      if ((match[1] ?? "").toLowerCase() === wanted) return match[2] ?? match[3] ?? match[4] ?? "";
    }
    return undefined;
  };
  const resolveWorkspaceImport = (fromFile, spec) => {
    if (spec.startsWith(".") || spec.startsWith("@/") || spec.startsWith("node:")) return undefined;
    const parts = spec.split("/");
    const pkgName = spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
    if (pkgName === "") return undefined;
    const sub = spec === pkgName ? "" : spec.slice(pkgName.length + 1);
    let dir = dirname(fromFile);
    let owner;
    while (true) {
      const pkgPath = join(dir, "package.json");
      if (existsSync(pkgPath)) {
        try { owner = JSON.parse(readFileSync(pkgPath, "utf8")); } catch { owner = undefined; }
        break;
      }
      if (dir === root) break;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    if (owner === undefined) return undefined;
    const deps = Object.assign({}, owner.dependencies || {}, owner.devDependencies || {});
    if (deps[pkgName] === undefined) return undefined;
    const locations = [join(dir, "node_modules", pkgName), join(root, "node_modules", pkgName)];
    if (existsSync(join(root, "packages"))) {
      for (const name of readdirSync(join(root, "packages"))) locations.push(join(root, "packages", name));
    }
    let pkgDir;
    for (const location of locations) {
      const manifest = join(location, "package.json");
      if (!existsSync(manifest)) continue;
      try {
        const parsed = JSON.parse(readFileSync(manifest, "utf8"));
        if (parsed.name === pkgName) { pkgDir = location; break; }
      } catch {}
    }
    if (pkgDir === undefined) return undefined;
    let manifest;
    try { manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")); } catch { return undefined; }
    const pick = (value) => {
      if (typeof value === "string") return value;
      if (value && typeof value === "object") return pick(value.import || value.default || value.require || value.node);
      return undefined;
    };
    let target;
    const exportsField = manifest.exports;
    if (typeof exportsField === "string" && sub === "") target = exportsField;
    else if (exportsField && typeof exportsField === "object" && !Array.isArray(exportsField)) {
      const key = sub === "" ? "." : "./" + sub;
      if (exportsField[key] !== undefined) target = pick(exportsField[key]);
      else {
        for (const pattern of Object.keys(exportsField)) {
          if (!pattern.includes("*")) continue;
          const star = pattern.indexOf("*");
          const prefix = pattern.slice(0, star);
          const suffix = pattern.slice(star + 1);
          if (key.startsWith(prefix) && key.endsWith(suffix) && key.length >= prefix.length + suffix.length) {
            const mapped = pick(exportsField[pattern]);
            if (typeof mapped === "string") target = mapped.replace("*", key.slice(prefix.length, key.length - suffix.length));
            break;
          }
        }
      }
    }
    if (target === undefined && sub === "" && typeof manifest.main === "string") target = manifest.main;
    if (target === undefined && sub !== "") target = "./" + sub;
    if (typeof target !== "string") return undefined;
    const base = join(pkgDir, target);
    for (const candidate of [base, base + ".tsx", base + ".ts", base + ".jsx", base + ".js", join(base, "index.tsx"), join(base, "index.ts")]) {
      if (existsSync(candidate)) return candidate;
    }
    return undefined;
  };
  const fileHasUseClient = (filePath, seen) => {
    if (!filePath || !existsSync(filePath) || seen.has(filePath) || !statSync(filePath).isFile()) return false;
    seen.add(filePath);
    const text = readFileSync(filePath, "utf8");
    if (/^\\s*["']use client["']\\s*;?/m.test(text.slice(0, 400))) return true;
    const dir = dirname(filePath);
    for (const match of text.matchAll(/(?:from|import)\\s+["']([^"']+)["']/g)) {
      const spec = match[1];
      if (!spec.startsWith(".") && !spec.startsWith("@/")) {
        const resolved = resolveWorkspaceImport(filePath, spec);
        if (resolved !== undefined && fileHasUseClient(resolved, seen)) return true;
        continue;
      }
      const base = spec.startsWith("@/") ? join(root, spec.slice(2)) : join(dir, spec);
      for (const candidate of [base, base + ".tsx", base + ".ts", base + ".jsx", base + ".js", join(base, "index.tsx"), join(base, "index.ts"), join(base, "index.jsx"), join(base, "index.js")]) {
        if (existsSync(candidate) && fileHasUseClient(candidate, seen)) return true;
      }
    }
    return false;
  };
  const origin = "http://127.0.0.1:" + port;
  const trioLayoutCandidates = ["app/layout.tsx", "app/layout.jsx"].map((name) => join(root, name));
  if (existsSync(join(root, "apps"))) {
    for (const appEntry of readdirSync(join(root, "apps"), { withFileTypes: true })) {
      if (appEntry.isDirectory()) {
        trioLayoutCandidates.push(join(root, "apps", appEntry.name, "app/layout.tsx"), join(root, "apps", appEntry.name, "app/layout.jsx"));
      }
    }
  }
  const trioLayoutFile = trioLayoutCandidates.find((path) => existsSync(path));
  const layoutHasClient = trioLayoutFile !== undefined && fileHasUseClient(trioLayoutFile, new Set());
  const htmlTargets = typeof trioPageRoutes !== "undefined" && trioPageRoutes.length > 0
    ? trioPageRoutes
    : (htmlHome ? [{ route: "/", file: undefined }] : []);
  const wiringProblems = [];
  for (const target of htmlTargets) {
    const pageRes = target.route === "/" ? { status: homeResponse.status, type: homeType, body: homeBody } : await (async () => {
      const r = await fetch(origin + target.route);
      return { status: r.status, type: r.headers.get("content-type") ?? "", body: await r.text() };
    })();
    if (pageRes.status !== 200) continue;
    const isHtml = /text\\/html/i.test(pageRes.type) || /<!doctype html|<html[\\s>]/i.test(pageRes.body);
    if (!isHtml) continue;
    const hasClient = target.file !== undefined ? (layoutHasClient || fileHasUseClient(target.file, new Set())) : /<script\\b/i.test(pageRes.body);
    const cleaned = stripNonDom(pageRes.body);
    if (!hasClient) {
      const formIds = new Set();
      for (const fm of cleaned.matchAll(/<form\\b([^<>]*)>/gi)) {
        const fid = (readAttr(fm[1] ?? "", "id") ?? "").trim();
        if (fid !== "") formIds.add(fid);
      }
      let formDepth = 0;
      for (const tm of cleaned.matchAll(/<(\\/?)([a-zA-Z][a-zA-Z0-9-]*)(\\s[^<>]*)?\\/?>/g)) {
        const closing = tm[1] === "/";
        const tag = (tm[2] ?? "").toLowerCase();
        const attrs = tm[3] ?? "";
        if (tag === "form") {
          formDepth = closing ? Math.max(0, formDepth - 1) : formDepth + 1;
          continue;
        }
        if (closing) continue;
        const formAttr = (readAttr(attrs, "form") ?? "").trim();
        const inForm = formDepth > 0 || (formAttr !== "" && formIds.has(formAttr));
        if (tag === "input" || tag === "select" || tag === "textarea") {
          const type = tag === "input" ? (readAttr(attrs, "type") ?? "text").trim().toLowerCase() : "";
          if (tag === "input" && type === "hidden") continue;
          if (!inForm) {
            wiringProblems.push("Fix: " + target.route + " renders a <" + tag + "> control outside a <form> on a server-rendered page. Wrap every interactive input, select, or textarea and its submit button inside a <form action='...' method='GET'> with a name attribute.");
            continue;
          }
          if (tag === "input" && ["submit", "button", "reset", "image"].includes(type)) continue;
          const name = (readAttr(attrs, "name") ?? "").trim();
          if (name === "") {
            wiringProblems.push("Fix: " + target.route + " renders a <" + tag + "> inside a <form> without a name attribute. Add a non-empty name='...' attribute so form submission sends the field value.");
          }
        } else if (tag === "button" && !inForm) {
          const btnType = (readAttr(attrs, "type") ?? "submit").trim().toLowerCase();
          if (target.file !== undefined || (btnType !== "button" && btnType !== "reset")) {
            wiringProblems.push("Fix: " + target.route + " renders a <button> outside a <form> on a server-rendered page. Put submit buttons inside a <form>, use a link (<a href='...'>) for navigation, or mark interactive client components with 'use client'.");
          }
        }
      }
    }
    const basePath = target.route.replace(/\\/$/, "") || "/";
    const baseUrl = new URL(basePath, origin);
    const baseText = normalizeText(pageRes.body);
    const linkGroups = new Map();
    const seenLinks = new Set();
    for (const am of cleaned.matchAll(/<a\\b([^<>]*)>/gi)) {
      const raw = (readAttr(am[1] ?? "", "href") ?? "").trim();
      if (raw === "" || raw.startsWith("#") || /^(?:mailto:|tel:|javascript:)/i.test(raw)) continue;
      let resolved;
      try { resolved = new URL(raw, baseUrl); } catch { continue; }
      if (resolved.origin !== baseUrl.origin || resolved.search === "") continue;
      const resolvedPath = resolved.pathname.replace(/\\/$/, "") || "/";
      if (resolvedPath !== basePath || seenLinks.has(resolved.href)) continue;
      seenLinks.add(resolved.href);
      const key = [...new Set([...resolved.searchParams.keys()])].sort().join(",");
      const list = linkGroups.get(key) ?? [];
      if (list.length < 3) {
        list.push({ href: resolved.pathname + resolved.search, url: resolved.href });
        linkGroups.set(key, list);
      }
    }
    for (const list of linkGroups.values()) {
      let anyChanged = false;
      let hadError = false;
      for (const item of list) {
        const lr = await fetch(item.url);
        const lb = await lr.text();
        if (lr.status >= 400) {
          wiringProblems.push("Fix: " + target.route + " links to " + item.href + ", which returned HTTP " + lr.status + ".");
          hadError = true;
          continue;
        }
        if (normalizeText(lb) !== baseText) anyChanged = true;
      }
      if (!hadError && !anyChanged && list[0] !== undefined) {
        wiringProblems.push("Fix: " + target.route + " links to " + list[0].href + ", but fetching it returns the same rendered page text as " + target.route + ". Read searchParams on " + target.route + " to render a distinct result, or point the link to the route that handles that query parameter.");
      }
    }
    for (const fm of cleaned.matchAll(/<form\\b([^<>]*)>([\\s\\S]*?)<\\/form>/gi)) {
      const fAttrs = fm[1] ?? "";
      const fBody = fm[2] ?? "";
      const method = (readAttr(fAttrs, "method") ?? "GET").trim().toUpperCase();
      if (method !== "GET") continue;
      const action = (readAttr(fAttrs, "action") ?? "").trim() || target.route;
      const fields = [];
      const seenNames = new Set();
      for (const cm of fBody.matchAll(/<(input|textarea)\\b([^<>]*)>/gi)) {
        const cTag = (cm[1] ?? "").toLowerCase();
        const cAttrs = cm[2] ?? "";
        const cType = cTag === "input" ? (readAttr(cAttrs, "type") ?? "text").trim().toLowerCase() : "";
        if (cTag === "input" && ["hidden", "submit", "button", "reset", "image"].includes(cType)) continue;
        const cName = (readAttr(cAttrs, "name") ?? "").trim();
        if (cName === "" || seenNames.has(cName)) continue;
        seenNames.add(cName);
        fields.push({ name: cName, sampleValue: cType === "email" ? "sample@example.com" : "sample" });
      }
      for (const sm of fBody.matchAll(/<select\\b([^<>]*)>([\\s\\S]*?)<\\/select>/gi)) {
        const sName = (readAttr(sm[1] ?? "", "name") ?? "").trim();
        if (sName === "" || seenNames.has(sName)) continue;
        seenNames.add(sName);
        let sampleValue = "sample";
        for (const om of (sm[2] ?? "").matchAll(/<option\\b([^<>]*)>/gi)) {
          const val = (readAttr(om[1] ?? "", "value") ?? "").trim();
          if (val !== "") { sampleValue = val; break; }
        }
        fields.push({ name: sName, sampleValue });
      }
      if (fields.length === 0) continue;
      let submitUrl;
      try { submitUrl = new URL(action, baseUrl); } catch { continue; }
      if (submitUrl.origin !== baseUrl.origin) continue;
      for (const field of fields) submitUrl.searchParams.set(field.name, field.sampleValue);
      const sr = await fetch(submitUrl.href);
      const sb = await sr.text();
      if (sr.status >= 400) {
        wiringProblems.push("Fix: GET form on " + target.route + " submits to " + submitUrl.pathname + submitUrl.search + ", which returned HTTP " + sr.status + ". Point the form action to a working page route.");
      } else if (typeof trioPageRoutes !== "undefined" && trioPageRoutes.length > 0) {
        const submitPath = submitUrl.pathname.replace(/\\/$/, "") || "/";
        if (submitPath === basePath && normalizeText(sb) === baseText) {
          wiringProblems.push("Fix: GET form on " + target.route + " submits " + fields[0].name + "=" + fields[0].sampleValue + " to " + target.route + ", but the rendered page text is unchanged. Read searchParams on " + target.route + " to render a result or message for submitted queries, or set action to the route that handles that search.");
        }
      }
    }
  }
  if (wiringProblems.length > 0) fail([...new Set(wiringProblems)].join("\\n"));
  if (!(bootApps.length > 0 && primaryHtml)) {
    const healthResponse = await fetch("http://127.0.0.1:" + port + "/health");
    let healthJson;
    try {
      healthJson = await healthResponse.json();
    } catch {
      fail("Fix: GET /health must return JSON with a status string.");
    }
    if (typeof healthJson.status !== "string" || healthJson.status === "") {
      fail("Fix: GET /health must return JSON with a status string.");
    }
  }
  const contractPath = join(root, "api-contract.json");
  if (existsSync(contractPath)) {
    const contract = JSON.parse(readFileSync(contractPath, "utf8"));
    for (const endpoint of contract.endpoints ?? []) {
      const response = await fetch("http://127.0.0.1:" + port + endpoint.path, { method: endpoint.method ?? "GET" });
      if (response.status !== 200) fail("Fix: " + endpoint.path + " did not return HTTP 200.");
      const body = await response.json();
      for (const key of endpoint.required ?? []) {
        if (!(key in body)) fail("Fix: " + endpoint.path + " is missing " + key + ".");
      }
    }
  }
  const { createRequire: createPlaywrightRequire } = process.getBuiltinModule("node:module");
  trioGateMark("boot", "pass");
  trioGateBegin("browser");
  const playwrightRoots = [...new Set([liveRoot, ...(typeof trioNextAppDirs !== "undefined" ? trioNextAppDirs : []), root])];
  const checkerEntry = (dir, name) => {
    const packageDir = join(dir, "node_modules", name);
    if (!existsSync(join(packageDir, "package.json"))) return undefined;
    const metadata = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
    const { realpathSync } = process.getBuiltinModule("node:fs");
    const real = realpathSync(packageDir);
    try {
      const requirePackage = createPlaywrightRequire(join(real, "package.json"));
      return pathToFileURL(requirePackage.resolve(metadata.name)).href;
    } catch {
      return pathToFileURL(join(real, metadata.main ?? "index.js")).href;
    }
  };
  let playwright;
  for (const appRoot of playwrightRoots) {
    for (const name of ["@playwright/test", "playwright"]) {
      const href = checkerEntry(appRoot, name);
      if (href === undefined) continue;
      try {
        const loaded = await import(href);
        const candidate = loaded.chromium ? loaded : loaded.default;
        if (candidate && candidate.chromium) {
          playwright = candidate;
          break;
        }
      } catch {}
    }
    if (playwright !== undefined) break;
  }
  if (playwright === undefined) fail("Fix: Playwright could not be loaded from the application. Add @playwright/test and run pnpm install; the browser checks cannot be skipped.");
  let TrioAxeBuilder;
  const axeRoots = typeof trioNextAppDirs !== "undefined" && trioNextAppDirs.length > 0 ? trioNextAppDirs : [liveRoot];
  if (htmlHome || (typeof trioPageRoutes !== "undefined" && trioPageRoutes.length > 0)) {
    for (const appRoot of axeRoots) {
      try {
        const href = checkerEntry(appRoot, "@axe-core/playwright");
        if (href === undefined) throw new Error("package is not installed");
        const loaded = await import(href);
        const candidate = typeof loaded.AxeBuilder === "function" ? loaded.AxeBuilder : (typeof loaded.default === "function" ? loaded.default : loaded.default?.default);
        if (typeof candidate !== "function") throw new Error("AxeBuilder export is missing");
        TrioAxeBuilder = candidate;
      } catch (error) {
        fail("Fix: @axe-core/playwright could not be loaded from " + (relative(root, appRoot) || ".") + ": " + String(error) + ". Add the pinned devDependency @axe-core/playwright and run pnpm install; the accessibility checks cannot be skipped.");
      }
    }
  }
  const trioAccessibility = async (page, route) => {
    if (typeof TrioAxeBuilder !== "function") fail("Fix: @axe-core/playwright could not be loaded; the accessibility checks cannot be skipped.");
    let result;
    try {
      result = await new TrioAxeBuilder({ page }).analyze();
    } catch (error) {
      fail("Fix: @axe-core/playwright failed to check " + route + ": " + String(error));
    }
    if (!result || !Array.isArray(result.violations)) fail("Fix: @axe-core/playwright returned no accessibility result for " + route + ".");
    const landmarkRules = ["landmark-no-duplicate-main", "landmark-main-is-top-level", "landmark-one-main"];
    const serious = result.violations.filter((item) => item.impact === "serious" || item.impact === "critical" || item.id === "color-contrast" || landmarkRules.includes(item.id));
    for (const item of serious) {
      const details = (item.nodes || []).slice(0, 5).map((node) => (node.target || []).join(" ") + ": " + String(node.failureSummary || "").split(String.fromCharCode(10)).filter(Boolean).slice(-1).join(" ")).join(" | ");
      trioVisualProblems.push("Fix: axe-core found serious accessibility violations on " + route + ": " + item.id + "." + (details ? " " + details : ""));
    }
  };
  if (playwright !== undefined) {
    let browser;
    let launchError = "";
    try {
      browser = await playwright.chromium.launch({ headless: true });
    } catch (error) {
      browser = undefined;
      launchError = String(error);
    }
    if (browser === undefined) fail("Fix: Chromium could not be launched for the browser checks. " + launchError);
    if (browser !== undefined) {
      if (typeof trioPageRoutes !== "undefined" && trioPageRoutes.length > 0) {
        const liveProblems = [];
        const liveFail = (message) => { liveProblems.push(message); };
        const mobile = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
        const trioStylesheetRequests = [];
        mobile.on("response", (seen) => {
          const url = seen.url();
          const kind = seen.request().resourceType();
          if (kind !== "stylesheet" && !/\\.css(?:\\?|$)/.test(url)) return;
          trioStylesheetRequests.push(url + " status " + String(seen.status()) + " content-type " + (seen.headers()["content-type"] || ""));
        });
        trioNetworkMonitor(mobile.context(), "http://127.0.0.1:" + port, (message) => trioVisualProblems.push(message));
        for (const target of trioPageRoutes) {
          const response = await mobile.goto("http://127.0.0.1:" + port + target.route, { waitUntil: "networkidle" });
          if (response === null || response.status() !== 200) liveFail("Fix: GET " + target.route + " did not return HTTP 200.");
          const contentType = response === null ? "" : (response.headers()["content-type"] || "");
          if (response !== null && response.status() === 200 && contentType !== "" && !contentType.toLowerCase().includes("text/html")) {
            liveFail("Fix: GET " + target.route + " returned " + contentType + " instead of HTML. Serve a UI page at app" + (target.route === "/" ? "" : target.route) + "/page.tsx.");
          }
          const look = await mobile.evaluate(() => {
            const sheets = [...document.styleSheets].filter((sheet) => {
              try { return sheet.cssRules.length > 0; } catch { return true; }
            });
            const navLinks = [...document.querySelectorAll("header a[href], nav a[href]")].map((a) => {
              const href = a.getAttribute("href") || "";
              try { return new URL(href, location.href).pathname.replace(/\\/$/, "") || "/"; } catch { return href; }
            });
            const small = [];
            for (const control of document.querySelectorAll("input, select, textarea, button")) {
              if (control instanceof HTMLInputElement && ["hidden", "checkbox", "radio"].includes(control.type)) continue;
              const rect = control.getBoundingClientRect();
              if (rect.width === 0 && rect.height === 0) continue;
              if (rect.height < 44) small.push(control.tagName.toLowerCase() + " " + Math.round(rect.height) + "px");
            }
            return {
              styled: sheets.length > 0,
              font: getComputedStyle(document.body).fontFamily,
              navLinks,
              small,
              overflow: document.documentElement.scrollWidth > window.innerWidth,
            };
          });
          if (!look.styled) liveFail("Fix: " + target.route + " loads no stylesheet.");
          if (/times new roman/i.test(look.font)) {
            liveFail("Fix: " + target.route + " renders in the browser default font Times New Roman. Load app/globals.css with system-ui, -apple-system, sans-serif.");
            let resolvedFont = "";
            try {
              const session = await mobile.context().newCDPSession(mobile);
              await session.send("DOM.enable");
              await session.send("CSS.enable");
              const documentNode = await session.send("DOM.getDocument");
              const bodyNode = await session.send("DOM.querySelector", { nodeId: documentNode.root.nodeId, selector: "body" });
              const platformFonts = await session.send("CSS.getPlatformFontsForNode", { nodeId: bodyNode.nodeId });
              resolvedFont = (platformFonts.fonts || []).map((item) => item.familyName).filter(Boolean).join(", ");
              await session.detach();
            } catch {}
            let playwrightVersion = "";
            for (const candidate of ["node_modules/playwright/package.json", "node_modules/playwright-core/package.json", "node_modules/@playwright/test/package.json"]) {
              try {
                const version = JSON.parse(readFileSync(join(root, candidate), "utf8")).version;
                if (typeof version === "string" && version !== "") { playwrightVersion = version; break; }
              } catch {}
            }
            const executable = typeof playwright.chromium.executablePath === "function" ? playwright.chromium.executablePath() : "";
            liveFail("font evidence: computed " + look.font + "; resolved " + (resolvedFont === "" ? "none" : resolvedFont) + "; playwright " + (playwrightVersion === "" ? "unknown" : playwrightVersion) + "; chromium " + browser.version() + " " + executable + "; url " + mobile.url() + "; port " + String(port) + "; stylesheets " + (trioStylesheetRequests.length === 0 ? "none" : trioStylesheetRequests.join(" | ")));
          }
          if (look.small.length > 0) liveFail("Fix: " + target.route + " has controls shorter than 44px at 390px mobile width: " + look.small.join(", ") + ".");
          if (look.overflow) liveFail("Fix: " + target.route + " overflows horizontally at 390px.");
          await trioAccessibility(mobile, target.route);
          if (trioPageRoutes.length > 1) {
            const missing = trioPageRoutes.map((page) => page.route).filter((route) => !look.navLinks.includes(route));
            if (missing.length > 0) liveFail("Fix: the shared <nav> on " + target.route + " does not link to these pages: " + missing.join(", ") + ". Link every page from the shared navigation rendered by app/layout.tsx.");
          }
        }
        await mobile.context().close();
        trioVisualProblems.push(...liveProblems);
      }
      for (const viewport of ${viewports}) {
        const page = await (await browser.newContext({ viewport })).newPage();
        trioNetworkMonitor(page.context(), "http://127.0.0.1:" + port, (message) => trioVisualProblems.push(message));
        const problems = [];
        page.on("console", (msg) => {
          if (msg.type() === "error") problems.push(msg.text());
        });
        page.on("pageerror", (error) => problems.push(String(error)));
        page.on("response", (response) => {
          if (response.status() >= 400) problems.push(response.url() + " " + response.status());
        });
        await page.goto("http://127.0.0.1:" + port + "/", { waitUntil: "networkidle" });
        const metrics = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          lang: document.documentElement.getAttribute("lang") || "",
          hasMain: Boolean(document.querySelector("main, [role='main']")),
        }));
        if ((${adapter.id === "nextjs" ? "true" : "viewport.width === 390"}) && metrics.scrollWidth > metrics.innerWidth) {
          fail("Fix: mobile viewport overflow " + metrics.scrollWidth + " > " + metrics.innerWidth + ".");
        }
        if (htmlHome) {
          if (metrics.lang === "") fail("Fix: HTML products must set html lang.");
          if (!metrics.hasMain) fail("Fix: HTML products must include a main landmark.");
          const unlabeled = await page.evaluate(() => {
            const bad = [];
            for (const input of document.querySelectorAll("input, select, textarea")) {
              const id = input.getAttribute("id");
              const labelled = (id && document.querySelector("label[for='" + id + "']")) || input.getAttribute("aria-label") || input.closest("label");
              if (!labelled) bad.push(input.outerHTML);
            }
            for (const image of document.querySelectorAll("img")) {
              if (!image.getAttribute("alt")) bad.push(image.outerHTML);
            }
            return bad;
          });
          if (unlabeled.length > 0) fail("Fix: accessibility labels or alt text are missing on: " + unlabeled.slice(0, 3).join(" | ") + ". Add a matching <label htmlFor='...'> or aria-label on every input/select/textarea and alt on every img.");
          const button = page.locator("button, [type='submit'], a[href]").first();
          if (await button.count()) {
            await button.focus();
            const focused = await page.evaluate(() => document.activeElement && document.activeElement !== document.body);
            if (!focused) fail("Fix: primary controls must be keyboard focusable.");
          }
          await trioAccessibility(page, "/");
        }
        if (problems.length > 0) trioVisualProblems.push("Fix: browser errors: " + problems.join("; "));
        await page.context().close();
      }

      await browser.close();
    }
  }
  if (existsSync(join(root, "pnpm-workspace.yaml")) && existsSync(join(root, "apps"))) {
    const strayJourneySpecs = files
      .map((file) => relative(root, file).replaceAll("\\\\", "/"))
      .filter((rel) => trioIsAnyJourneySpecPath(rel) && !trioIsRunJourneySpecPath(rel, true) && /@playwright\\/test/.test(readFileSync(join(root, rel), "utf8")));
    if (strayJourneySpecs.length > 0) {
      fail("Fix: journey spec outside the Playwright run locations (apps/<app>/{" + TRIO_JOURNEY_SPEC_DIRS.join(",") + "}/**/*.{spec,journey}.{ts,tsx,js,mjs}): " + strayJourneySpecs.join(", ") + ". Move it into a run location so the gate executes it.");
    }
    const journeySpecs = files.filter((file) => {
      const rel = relative(root, file).replaceAll("\\\\", "/");
      return trioIsRunJourneySpecPath(rel, true) && /@playwright\\/test/.test(readFileSync(file, "utf8"));
    });
    if (journeySpecs.length > 0) {
      const appDirs = [...new Set(journeySpecs.map((file) => relative(root, file).replaceAll("\\\\", "/").split("/").slice(0, 2).join("/")))];
      for (const appRel of appDirs) {
        const appDir = join(root, appRel);
        const cliCandidates = [join(appDir, "node_modules/@playwright/test/cli.js"), join(root, "node_modules/@playwright/test/cli.js")];
        const cli = cliCandidates.find((candidate) => existsSync(candidate));
        if (cli === undefined) {
          fail("Fix: @playwright/test is not installed in " + appRel + ". Add the pinned @playwright/test dev dependency, run pnpm install --frozen-lockfile, then run pnpm --filter ./" + appRel + " exec playwright install chromium.");
        }
        const configPath = join(process.env.TMPDIR || "/tmp", "trio-playwright-gate-" + process.pid + ".cjs");
        mkdirSync(dirname(configPath), { recursive: true });
        const specs = journeySpecs.filter((file) => relative(root, file).replaceAll("\\\\", "/").startsWith(appRel + "/"));
        const configRequire = existsSync(join(appDir, "node_modules/@playwright/test")) ? join(appDir, "node_modules/@playwright/test") : join(root, "node_modules/@playwright/test");
        writeFileSync(configPath, "const { defineConfig } = require(" + JSON.stringify(configRequire) + ");\\nmodule.exports = defineConfig({\\n  testDir: " + JSON.stringify(appDir) + ",\\n  testMatch: " + JSON.stringify(trioJourneyTestMatchPatterns()) + ",\\n  reporter: [[\\"list\\"]],\\n  outputDir: " + JSON.stringify(join(process.env.TMPDIR || "/tmp", "trio-playwright-results-" + process.pid)) + ",\\n  projects: [{ name: \\"mobile-390\\", use: { viewport: { width: 390, height: 844 } } }],\\n  use: { baseURL: \\"http://127.0.0.1:" + port + "\\" },\\n});\\n");
        const networkFs = process.getBuiltinModule("node:fs");
        const networkGuard = join(process.env.TMPDIR || "/tmp", "trio-network-guard-" + process.pid);
        const networkLog = networkGuard + ".log";
        const networkReady = networkGuard + ".ready";
        const networkPreload = networkGuard + ".cjs";
        writeFileSync(networkLog, "");
        writeFileSync(networkReady, "");
        writeFileSync(networkPreload, [
          "(() => {",
          "const monitor = " + trioNetworkMonitor.toString() + ";",
          "(" + trioInstallJourneyNetworkMonitor.toString() + ")();",
          "})();",
        ].join(String.fromCharCode(10)));
        const ran = spawnSync(process.execPath, [cli, "test", "--config", configPath], {
          cwd: appDir,
          encoding: "utf8",
          timeout: 300000,
          env: {
            ...process.env,
            CI: "1",
            NODE_OPTIONS: [process.env.NODE_OPTIONS || "", "--require=" + JSON.stringify(networkPreload)].filter(Boolean).join(" "),
            TRIO_NETWORK_ACTIVE: "1",
            TRIO_NETWORK_ORIGIN: "http://127.0.0.1:" + port,
            TRIO_NETWORK_PLAYWRIGHT: configRequire,
            TRIO_NETWORK_LOG: networkLog,
            TRIO_NETWORK_READY: networkReady,
          },
        });
        const output = String(ran.stdout || "") + String(ran.stderr || "");
        const networkProblems = readFileSync(networkLog, "utf8").split(String.fromCharCode(10)).filter(Boolean);
        const networkMonitored = readFileSync(networkReady, "utf8").length > 0;
        for (const temporary of [networkLog, networkReady, networkPreload]) networkFs.rmSync(temporary, { force: true });
        trioVisualProblems.push(...networkProblems);
        if (ran.status === 0 && !networkMonitored) trioVisualProblems.push("Fix: Playwright network monitor did not observe any browser context during the journey tests for " + appRel + ".");
        if (ran.status !== 0) {
          if (/Executable doesn't exist|browserType\\.launch.*(?:install|executable)/i.test(output)) {
            fail("Fix: the Playwright Chromium browser is missing. Run pnpm --filter ./" + appRel + " exec playwright install chromium.\\n" + output);
          }
          const failed = output.split(/\\r?\\n/).filter((line) => /^\\s+\\[.+\\] \\u203a /.test(line) || /^\\s+\\d+\\) \\[/.test(line)).map((line) => line.trim());
          fail("Fix: Playwright journey tests failed against the live app at http://127.0.0.1:" + port + ": " + [...new Set(failed)].join("; ") + "\\n" + output);
        }
      }
    }
  }
  if (bootApps.length > 1) {
    const orderedBoot = [...bootApps.filter((app) => app.dir === "apps/web" || app.dir.endsWith("-web")), ...bootApps.filter((app) => app.dir !== "apps/web" && !app.dir.endsWith("-web"))];
    for (const app of orderedBoot.slice(1)) {
      const appDir = join(root, app.dir);
      const appPkg = JSON.parse(readFileSync(join(appDir, "package.json"), "utf8"));
      if (!appPkg.scripts || typeof appPkg.scripts.start !== "string" || appPkg.scripts.start.trim() === "") fail("Fix: " + app.dir + " has no start script.");
      const appPort = await freePort();
      const appChild = spawn("npm", ["start"], { cwd: appDir, env: { ...process.env, PORT: String(appPort) }, stdio: "ignore", detached: true });
      try {
        const booted = await waitForApp("http://127.0.0.1:" + appPort);
        if (!booted.json && !booted.html) fail("Fix: " + app.dir + " live boot expected GET /health JSON with a status string, or HTTP 200 HTML on GET / for a web app. " + healthRule);
        console.log("trio-product-gate: booted " + app.dir);
      } finally {
        if (appChild.pid) {
          try { process.kill(-appChild.pid, "SIGTERM"); } catch { try { appChild.kill("SIGTERM"); } catch {} }
        }
      }
    }
  }
} finally {
  if (child.pid) {
    try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch {} }
  }
}

trioGateMark("browser", "pass");
if (trioVisualProblems.length > 0) fail([...new Set(trioVisualProblems)].join("\\n"));

{
  const trioFinalAcceptanceDir = trioGitDirectory();
  if (trioFinalAcceptanceDir !== undefined) {
    const trioFinalMappingProblems = recordedMappingProblems(root, trioFinalAcceptanceDir);
    if (trioFinalMappingProblems.length > 0) fail(trioFinalMappingProblems.join(String.fromCharCode(10)));
  }
}

const trioPassedHash = trioWorktreeHash();
const trioPassedStamp = trioGateStampPath();
if (trioBuilderSide && trioPassedStamp !== undefined && trioPassedHash !== "") writeFileSync(trioPassedStamp, trioPassedHash + String.fromCharCode(10));
console.log(trioGateSummary(undefined, ""));
console.log("trio-product-gate: ok");
`;
}

function qualitySteps(tools: QualityTools): string {
  const steps: string[] = [];
  if (tools.coverage) {
    steps.push(`      - name: coverage
        run: npm test -- --experimental-test-coverage`);
  }
  if (tools.dependency_audit) {
    steps.push(`      - name: dependency_audit
        run: npm audit --omit=dev`);
  }
  if (tools.container_scan) {
    steps.push(`      - name: container_scan
        run: docker build -t trio-product:gate .`);
  }
  if (tools.load_smoke) {
    steps.push(`      - name: load_smoke
        run: node scripts/trio-product-gate.mjs`);
  }
  if (tools.otel) {
    steps.push(`      - name: otel
        run: node -e "import('@opentelemetry/api').then(() => console.log('otel hook ready')).catch(() => console.log('otel hook skipped'))"`);
  }
  return steps.join("\n");
}

export function workflowText(tools: QualityTools): string {
  const extra = qualitySteps(tools);
  return `name: trio-product-gate

on:
  pull_request:
  push:
    branches: [main]

jobs:
  gate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - name: install
        run: if [ -f pnpm-lock.yaml ]; then corepack enable && pnpm install --frozen-lockfile && pnpm -r exec playwright install --with-deps chromium; else npm install --no-audit --no-fund && npx playwright install --with-deps chromium; fi
      - name: tests
        run: if [ -f turbo.json ] && grep -q '"test": "turbo' package.json && [ -x node_modules/.bin/turbo ]; then if git rev-parse --is-inside-work-tree >/dev/null 2>&1 && { git rev-parse --verify origin/main >/dev/null 2>&1 || git rev-parse --verify main >/dev/null 2>&1; }; then node_modules/.bin/turbo run test --affected; else node_modules/.bin/turbo run test; fi; else npm test; fi
      - name: product-gate
        run: npm run gate
      - name: health
        run: node scripts/trio-product-gate.mjs
${extra === "" ? "" : `${extra}\n`}`;
}

function writeIfDifferent(path: string, content: string): void {
  if (existsSync(path) && readFileSync(path, "utf8") === content) return;
  writeFileSync(path, content);
}

export function attachProductGate(
  root: string,
  charterOrStack: readonly { type: string; title: string; content: string }[] | string = [],
  stack?: string,
): string[] {
  const charter = typeof charterOrStack === "string" ? [] : charterOrStack;
  const resolvedStack = typeof charterOrStack === "string" ? charterOrStack : stack;
  const written: string[] = [];
  const policy = loadProductPolicyFile(root);
  const adapter = resolveStackAdapter(resolvedStack, root);
  const mergedCharter =
    adapter.id === "nextjs" || adapter.id === "nestjs"
      ? [...charter, ...turborepoCharterEntries().filter((entry) => !charter.some((item) => item.title === entry.title))]
      : charter;
  const snapshot = writeCharterSnapshot(root, mergedCharter);
  if (snapshot !== undefined) written.push(snapshot);
  const workflowPath = join(root, ".github/workflows/trio-product-gate.yml");
  mkdirSync(dirname(workflowPath), { recursive: true });
  writeIfDifferent(workflowPath, workflowText(policy.qualityTools));
  written.push(".github/workflows/trio-product-gate.yml");

  const scriptPath = join(root, "scripts/trio-product-gate.mjs");
  mkdirSync(dirname(scriptPath), { recursive: true });
  writeIfDifferent(scriptPath, productGateScript(adapter.id));
  written.push("scripts/trio-product-gate.mjs");

  const pkgPath = join(root, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string> };
      const scripts = { ...(pkg.scripts ?? {}) };
      if (typeof scripts.test !== "string" || scripts.test.trim() === "") scripts.test = isTurboAppsMonorepo(root) ? "turbo run test" : "node --test";
      scripts.gate = "node scripts/trio-product-gate.mjs";
      writeIfDifferent(pkgPath, `${JSON.stringify({ ...pkg, scripts }, null, 2)}\n`);
      written.push("package.json");
    } catch {
      return written;
    }
  }

  const tlaDir = join(root, "tla");
  const specDir = join(root, "spec");
  if (!existsSync(tlaDir) && !existsSync(specDir)) {
    const files: string[] = [];
    walkFiles(root, files);
    if (files.some((file) => file.endsWith(".tla"))) {
      mkdirSync(tlaDir, { recursive: true });
    }
  }
  return written;
}

export function productSecretProblems(root: string): string[] {
  const files: string[] = [];
  walkFiles(root, files);
  const problems: string[] = [];
  for (const path of files) {
    const text = readFileSync(path, "utf8");
    if (SECRET.test(text)) problems.push(`Fix: ${relative(root, path).replaceAll("\\", "/")} contains a hardcoded secret.`);
  }
  return problems;
}

export function productSyntaxProblems(root: string): string[] {
  const files: string[] = [];
  walkFiles(root, files);
  const problems: string[] = [];
  for (const path of files.sort()) {
    if (!/\.(?:js|cjs|mjs)$/i.test(path)) continue;
    const rel = relative(root, path).replaceAll("\\", "/");
    const result = spawnSync("node", ["--check", rel], { cwd: root, encoding: "utf8", timeout: 10_000, env: childEnv() });
    if (result.status !== 0) problems.push(`Fix: ${rel} failed node --check.`);
  }
  return problems;
}

export function productGateIntegrityProblems(root: string): string[] {
  const problems: string[] = [];
  const git = (args: readonly string[]): { ok: boolean; out: string } => {
    const ran = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
    return { ok: ran.status === 0, out: String(ran.stdout ?? "") };
  };
  const inside = git(["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.out.trim() !== "true") return problems;
  const bases: string[] = [];
  if (git(["rev-parse", "--verify", "--quiet", "HEAD"]).ok) bases.push("HEAD");
  for (const ref of ["origin/main", "main"]) {
    const merge = git(["merge-base", ref, "HEAD"]);
    if (merge.ok && merge.out.trim() !== "") {
      bases.push(merge.out.trim());
      break;
    }
  }
  const stack = resolveStackAdapter(undefined, root).id;
  const expectedGate = productGateScript(stack);
  const expectedWorkflow = workflowText(loadProductPolicyFile(root).qualityTools);
  const checks: readonly { path: string; expected: string; label: string }[] = [
    { path: "scripts/trio-product-gate.mjs", expected: expectedGate, label: "Trio gate file" },
    { path: ".github/workflows/trio-product-gate.yml", expected: expectedWorkflow, label: "Trio gate workflow" },
    { path: ".github/workflows/gate.yml", expected: expectedWorkflow, label: "Trio gate workflow" },
  ];
  for (const check of checks) {
    const full = join(root, check.path);
    const present = existsSync(full);
    const current = present ? readFileSync(full, "utf8") : undefined;
    const before = bases.map((base) => {
      const shown = git(["show", `${base}:${check.path}`]);
      return shown.ok ? shown.out : undefined;
    });
    const existed = before.some((text) => text !== undefined);
    if (!present) {
      if (existed) problems.push(`Fix: restore ${check.path}. Do not delete the ${check.label}.`);
      continue;
    }
    if (current === check.expected) continue;
    if (before.length > 0 && before.every((text) => text === current)) continue;
    if (!existed && check.path === ".github/workflows/gate.yml") continue;
    problems.push(
      `Fix: restore ${check.path}. The AI builder must not modify or delete the ${check.label}; Trio refreshes it itself.`,
    );
  }
  return problems;
}

export function committedBuildArtefactProblems(root: string): string[] {
  const ran = spawnSync("git", ["-C", root, "ls-files"], { encoding: "utf8" });
  if (ran.status !== 0) return [];
  const problems: string[] = [];
  for (const line of String(ran.stdout ?? "").split("\n")) {
    const rel = line.trim().replaceAll("\\", "/");
    if (rel === "") continue;
    if (/\.tsbuildinfo$/i.test(rel) || /(?:^|\/)\.next\//.test(rel)) {
      problems.push(
        `Fix: ${rel} is a committed build artefact. Remove it with git rm --cached and add *.tsbuildinfo and .next/ to .gitignore.`,
      );
    }
  }
  return problems;
}

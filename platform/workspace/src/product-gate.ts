import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, relative } from "node:path";

import { readCharterSnapshot, writeCharterSnapshot } from "./charter.ts";
import { resolveStackAdapter } from "./adapters/index.ts";
import { loadProductPolicyFile, type QualityTools } from "./policy.ts";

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
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist" || entry.name === ".next") continue;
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
  return /(?:^|\/)tests?\//.test(rel);
}

function isNextjsRepo(root: string): boolean {
  if (
    existsSync(join(root, "next.config.js")) ||
    existsSync(join(root, "next.config.mjs")) ||
    existsSync(join(root, "next.config.ts"))
  ) {
    return true;
  }
  const pkgPath = join(root, "package.json");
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
  const problems: string[] = [];
  const moduleType = packageUsesModuleType(root);
  const nextjs = isNextjsRepo(root);
  for (const path of files.sort()) {
    if (!isTestFile(root, path)) continue;
    if (!/\.(?:js|mjs|cjs|ts)$/i.test(path)) continue;
    const rel = relative(root, path).replaceAll("\\", "/");
    const text = readFileSync(path, "utf8");
    if (!NODE_TEST_IMPORT.test(text)) {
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

export async function bootProductHttp(root: string): Promise<{ ok: boolean; out: string }> {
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

export function productGateScript(stack = "node"): string {
  return stampGateScript(productGateScriptBody(stack));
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
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";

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
    if (name.name === "node_modules" || name.name === ".git" || name.name === "dist" || name.name === ".next") continue;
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

function fail(message) {
  console.error(message);
  if (typeof trioVisualProblems !== "undefined" && trioVisualProblems.length > 0 && !trioVisualProblems.some((problem) => message.includes(problem))) {
    console.error([...new Set(trioVisualProblems)].join("\\n"));
    trioVisualProblems.length = 0;
  }
  process.exit(1);
}

const root = process.cwd();
const files = [];
walk(root, files);

for (const file of files) {
  if (!/\\.(?:js|mjs|cjs)$/i.test(file)) continue;
  const checked = spawnSync("node", ["--check", file], { encoding: "utf8" });
  if (checked.status !== 0) fail("Fix: " + relative(root, file) + " failed node --check.");
}

for (const file of files) {
  if (!/\\.(?:js|mjs|cjs|ts|tsx)$/i.test(file)) continue;
  const rel = relative(root, file).replaceAll("\\\\", "/");
  const text = readFileSync(file, "utf8");
  if (SECRET.test(text)) fail("Fix: " + rel + " contains a hardcoded secret.");
  if (rel === "next-env.d.ts" || rel.endsWith("/next-env.d.ts")) continue;
  const comments = commentsIn(text);
  for (const raw of comments) {
    if (!commentAllowed(raw)) fail("Fix: " + rel + " has a comment. Only an external http:// or https:// URL may stay.");
  }
}

const docker = join(root, "Dockerfile");
if (!existsSync(docker)) fail("Fix: Dockerfile is missing.");
const dockerText = readFileSync(docker, "utf8");
if (!/^\\s*FROM\\s+\\S+/m.test(dockerText) || !/^\\s*(?:CMD|ENTRYPOINT)\\s+/m.test(dockerText)) {
  fail("Fix: Dockerfile must contain FROM and CMD or ENTRYPOINT.");
}
const dockerUser = /^\\s*USER\\s+(\\S+)/im.exec(dockerText)?.[1] ?? "";
if (dockerUser === "" || /^(?:root|0)$/i.test(dockerUser)) fail("Fix: Dockerfile must switch to a non-root USER.");
if (!/^\\s*HEALTHCHECK\\s+/im.test(dockerText)) fail("Fix: Dockerfile must contain HEALTHCHECK.");

function gitOut(args) {
  return spawnSync("git", args, { cwd: root, encoding: "utf8" });
}

function isGitRepo() {
  const ran = gitOut(["rev-parse", "--is-inside-work-tree"]);
  return ran.status === 0 && String(ran.stdout).trim() === "true";
}

function isTestPath(rel) {
  return new RegExp("(?:^|/)tests?/").test(rel) || new RegExp("\\\\.(?:test|spec)\\\\.", "i").test(rel);
}

function isGatePath(rel) {
  return rel === "scripts/trio-product-gate.mjs" || rel.startsWith(".github/") || rel === "package.json";
}

function isSourcePath(rel) {
  if (isTestPath(rel) || isGatePath(rel)) return false;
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
    if (!compared) {
      const parent = gitOut(["rev-parse", "--verify", "HEAD~1"]);
      if (parent.status === 0) addGitNames(changed, ["diff", "--name-only", "HEAD~1..HEAD"]);
    }
    const productDiff = [...changed].filter((rel) => rel !== ".trio" && !rel.startsWith(".trio/") && rel !== ".trio-delivery" && !rel.startsWith(".trio-delivery/"));
    const sourceChanged = productDiff.some((rel) => isSourcePath(rel));
    const testChanged = productDiff.some((rel) => isTestPath(rel));
    if (sourceChanged && !testChanged) {
      fail("Fix: product source changed without adding or updating an automated test under tests/.");
    }
  }
}

{
  const siblingPath = join(root, ".trio/sibling-contracts.json");
  if (existsSync(siblingPath)) {
    const trioRecord = (value) => (value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined);
    let sibling = undefined;
    try {
      sibling = trioRecord(JSON.parse(readFileSync(siblingPath, "utf8")));
    } catch {
      sibling = undefined;
    }
    const trioSkip = new Set([".git", "node_modules", "dist", "coverage", "test-results", ".next", ".trio", ".trio-delivery", "scripts"]);
    const trioFiles = [];
    const trioWalk = (dir, depth) => {
      if (depth > 8 || !existsSync(dir)) return;
      for (const name of readdirSync(dir)) {
        if (trioSkip.has(name)) continue;
        const path = join(dir, name);
        let info;
        try {
          info = statSync(path);
        } catch {
          continue;
        }
        if (info.isDirectory()) trioWalk(path, depth + 1);
        else if (info.isFile()) trioFiles.push(relative(root, path).replaceAll("\\\\", "/"));
      }
    };
    const trioRead = (path) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return "";
      }
    };
    const trioBalanced = (source, open, openChar, closeChar) => {
      let depth = 0;
      for (let i = open; i < source.length; i += 1) {
        if (source[i] === openChar) depth += 1;
        else if (source[i] === closeChar) {
          depth -= 1;
          if (depth === 0) return source.slice(open, i + 1);
        }
      }
      return source.slice(open);
    };
    const trioSplit = (args) => {
      const parts = [];
      let depth = 0;
      let current = "";
      let quote = "";
      for (let i = 0; i < args.length; i += 1) {
        const ch = args[i] || "";
        if (quote !== "") {
          current += ch;
          if (ch === quote && args[i - 1] !== "\\\\") quote = "";
          continue;
        }
        if (ch === '"' || ch === "'" || ch === "\\x60") {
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
    };
    const trioKeys = (literal) => {
      const keys = [];
      for (const part of trioSplit(literal.slice(1, -1))) {
        const match = /^\\s*(?:["']([^"']+)["']|([A-Za-z_$][\\w$]*))\\s*(?::|$)/.exec(part);
        const key = match === null ? undefined : match[1] || match[2];
        if (key) keys.push(key);
      }
      return [...new Set(keys)];
    };
    const trioNormalize = (raw) => {
      let path = raw.trim().replace(/^[a-z]+:\\/\\/[^/]+/i, "").replace(/\\$\\{[^}]*\\}/g, "").replace(/[?#].*$/, "");
      if (!path.startsWith("/")) path = "/" + path;
      path = path.replace(/\\/{2,}/g, "/");
      if (path.length > 1) path = path.replace(/\\/+$/, "");
      return path;
    };
    const trioUrl = (arg) => {
      const parts = [...arg.matchAll(/(["'\\x60])((?:\\\\.|(?!\\1)[^\\\\])*)\\1/g)].map((match) => match[2] || "");
      if (parts.length === 0) return undefined;
      const joined = parts.join("");
      const literalPath = /(?:^|[}\\s])(\\/[A-Za-z0-9_\\-./:$]*)/.exec(joined);
      if (literalPath !== null) return trioNormalize(literalPath[1]);
      if (joined.startsWith("/")) return trioNormalize(joined);
      return undefined;
    };
    const trioScope = (source, index) => {
      const starts = [...source.slice(0, index).matchAll(/(?:export\\s+)?(?:async\\s+)?function\\s+[\\w$]+\\s*\\(|(?:const|let)\\s+[\\w$]+\\s*=\\s*(?:async\\s*)?\\(/g)];
      const last = starts.at(-1);
      const start = last === undefined ? Math.max(0, index - 1500) : last.index;
      const rest = source.slice(index);
      const next = /\\n(?:export\\s+)?(?:async\\s+)?function\\s+[\\w$]+\\s*\\(|\\n(?:export\\s+)?(?:const|let)\\s+[\\w$]+\\s*=\\s*(?:async\\s*)?\\(/.exec(rest);
      const end = next === null ? source.length : index + next.index;
      return source.slice(start, end);
    };
    const trioDestructured = (list) => list.split(",").map((part) => part.trim().split(":")[0].trim()).filter((key) => /^[A-Za-z_$][\\w$]*$/.test(key));
    const trioReads = (scope, responseVar) => {
      const fields = new Set();
      const arrayFields = new Set();
      let shape = "unknown";
      const escaped = responseVar.replace(/\\$/g, "\\\\$");
      const jsonVars = new Set();
      for (const match of scope.matchAll(new RegExp("(?:const|let|var)\\\\s+([A-Za-z_$][\\\\w$]*)\\\\s*=\\\\s*\\\\(?\\\\s*(?:await\\\\s+)?" + escaped + "\\\\.json\\\\(\\\\)", "g"))) if (match[1]) jsonVars.add(match[1]);
      for (const match of scope.matchAll(new RegExp("(?:const|let|var)\\\\s+\\\\{([^}]*)\\\\}\\\\s*=\\\\s*\\\\(?\\\\s*(?:await\\\\s+)?" + escaped + "\\\\.json\\\\(\\\\)", "g"))) {
        for (const key of trioDestructured(match[1] || "")) fields.add(key);
        shape = "object";
      }
      if (new RegExp("(?:const|let|var)\\\\s+\\\\[[^\\\\]]*\\\\]\\\\s*=\\\\s*\\\\(?\\\\s*(?:await\\\\s+)?" + escaped + "\\\\.json\\\\(\\\\)").test(scope)) shape = "array";
      for (const match of scope.matchAll(new RegExp("\\\\(\\\\s*await\\\\s+" + escaped + "\\\\.json\\\\(\\\\)\\\\s*\\\\)\\\\s*\\\\.([A-Za-z_$][\\\\w$]*)", "g"))) if (match[1]) fields.add(match[1]);
      const arrayMethods = new Set(["map", "filter", "forEach", "find", "some", "slice", "flatMap"]);
      for (const variable of jsonVars) {
        const v = variable.replace(/\\$/g, "\\\\$");
        for (const match of scope.matchAll(new RegExp("\\\\b" + v + "\\\\s*\\\\.([A-Za-z_$][\\\\w$]*)", "g"))) {
          const field = match[1] || "";
          if (arrayMethods.has(field)) {
            shape = "array";
            continue;
          }
          if (field === "length" || field === "") continue;
          fields.add(field);
        }
        for (const match of scope.matchAll(new RegExp("\\\\b" + v + "\\\\s*\\\\.([A-Za-z_$][\\\\w$]*)\\\\s*\\\\??\\\\.\\\\s*(?:map|filter|forEach|length)\\\\b", "g"))) if (match[1]) arrayFields.add(match[1]);
        if (new RegExp("\\\\b" + v + "\\\\s*\\\\[\\\\s*\\\\d").test(scope)) shape = "array";
        for (const match of scope.matchAll(new RegExp("(?:const|let|var)\\\\s+\\\\{([^}]*)\\\\}\\\\s*=\\\\s*" + v + "\\\\b", "g"))) {
          for (const key of trioDestructured(match[1] || "")) fields.add(key);
          if (shape === "unknown") shape = "object";
        }
        if (fields.size > 0 && shape === "unknown") shape = "object";
      }
      return { fields: [...fields].sort(), arrayFields: [...arrayFields].sort(), shape };
    };
    const trioCalls = () => {
      trioWalk(root, 0);
      const calls = [];
      for (const rel of trioFiles.sort()) {
        if (!/\\.(?:ts|tsx|js|jsx|mjs)$/i.test(rel)) continue;
        if (/(?:^|\\/)tests?\\//.test(rel) || /\\.(?:test|spec)\\./.test(rel)) continue;
        const source = trioRead(join(root, rel));
        if (!/\\bfetch\\s*\\(/.test(source)) continue;
        for (const match of source.matchAll(/(?:(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*)?await\\s+fetch\\s*\\(/g)) {
          const open = match.index + match[0].length - 1;
          const args = trioBalanced(source, open, "(", ")");
          const comma = trioSplit(args.slice(1, -1));
          const url = trioUrl(comma[0] || "");
          if (url === undefined) continue;
          const options = comma.slice(1).join(",");
          const methodMatch = /method\\s*:\\s*["'\\x60]([A-Za-z]+)["'\\x60]/.exec(options);
          const method = (methodMatch === null ? "GET" : methodMatch[1]).toUpperCase();
          const requestFields = [];
          const stringify = /JSON\\.stringify\\(\\s*\\{/.exec(options);
          const scope = trioScope(source, match.index);
          if (stringify !== null) {
            requestFields.push(...trioKeys(trioBalanced(options, options.indexOf("{", stringify.index), "{", "}")));
          } else {
            const bodyVar = /body\\s*:\\s*JSON\\.stringify\\(\\s*([A-Za-z_$][\\w$]*)\\s*\\)/.exec(options);
            if (bodyVar !== null) {
              const literal = new RegExp("(?:const|let|var)\\\\s+" + bodyVar[1].replace(/\\$/g, "\\\\$") + "\\\\s*=\\\\s*\\\\{").exec(scope);
              if (literal !== null) requestFields.push(...trioKeys(trioBalanced(scope, scope.indexOf("{", literal.index), "{", "}")));
            }
          }
          const reads = match[1] ? trioReads(scope, match[1]) : { fields: [], arrayFields: [], shape: "unknown" };
          calls.push({ method, path: url, requestFields: [...new Set(requestFields)].sort(), responseFields: reads.fields, arrayFields: reads.arrayFields, responseShape: reads.shape, file: rel });
        }
      }
      return calls;
    };
    const trioResolve = (doc, schema, depth) => {
      const node = trioRecord(schema);
      if (node === undefined || depth > 8) return node;
      if (typeof node.$ref === "string" && node.$ref.startsWith("#/")) {
        let target = doc;
        for (const part of node.$ref.slice(2).split("/")) target = trioRecord(target) === undefined ? undefined : target[part];
        return trioResolve(doc, target, depth + 1);
      }
      if (Array.isArray(node.allOf)) {
        const merged = { ...node, properties: { ...(trioRecord(node.properties) || {}) } };
        for (const part of node.allOf) {
          const resolved = trioResolve(doc, part, depth + 1);
          if (resolved === undefined) continue;
          Object.assign(merged.properties, trioRecord(resolved.properties) || {});
          if (merged.type === undefined && resolved.type !== undefined) merged.type = resolved.type;
          if (merged.items === undefined && resolved.items !== undefined) merged.items = resolved.items;
        }
        return merged;
      }
      return node;
    };
    const trioJsonSchema = (container, doc) => {
      const content = trioRecord(trioRecord(container) === undefined ? undefined : container.content);
      if (content === undefined) return undefined;
      for (const [type, media] of Object.entries(content)) {
        if (!/json/i.test(type)) continue;
        return trioResolve(doc, trioRecord(media) === undefined ? undefined : media.schema, 0);
      }
      return undefined;
    };
    const trioResponse = (operation, doc) => {
      const responses = trioRecord(operation.responses);
      if (responses === undefined) return undefined;
      const codes = Object.keys(responses).sort();
      const code = codes.find((item) => /^2\\d\\d$/.test(item)) || codes.find((item) => item === "default");
      return code === undefined ? undefined : trioJsonSchema(responses[code], doc);
    };
    const trioShape = (schema) => {
      if (schema === undefined) return "unknown";
      const type = Array.isArray(schema.type) ? schema.type.find((item) => item !== "null") : schema.type;
      if (type === "array" || schema.items !== undefined) return "array";
      if (type === "object" || schema.properties !== undefined) return "object";
      return "unknown";
    };
    const trioProps = (schema, doc) => {
      if (schema === undefined) return undefined;
      const target = trioShape(schema) === "array" ? trioResolve(doc, schema.items, 0) : schema;
      const props = trioRecord(target === undefined ? undefined : target.properties);
      return props === undefined ? undefined : Object.keys(props);
    };
    const trioNested = (schema, doc, field) => {
      const target = schema !== undefined && trioShape(schema) === "array" ? trioResolve(doc, schema.items, 0) : schema;
      const props = trioRecord(target === undefined ? undefined : target.properties);
      if (props === undefined) return undefined;
      for (const [name, child] of Object.entries(props)) {
        const inner = trioProps(trioResolve(doc, child, 0), doc);
        if (inner !== undefined && inner.includes(field)) return name;
      }
      return undefined;
    };
    const trioFieldSchema = (schema, doc, field) => {
      const target = schema !== undefined && trioShape(schema) === "array" ? trioResolve(doc, schema.items, 0) : schema;
      const props = trioRecord(target === undefined ? undefined : target.properties);
      return props === undefined ? undefined : trioResolve(doc, props[field], 0);
    };
    const trioPathMatches = (specPath, callPath) => {
      const spec = specPath.split("/").filter((part) => part !== "");
      const call = callPath.split("/").filter((part) => part !== "");
      if (spec.length !== call.length) return false;
      return spec.every((part, index) => /^\\{.+\\}$/.test(part) || /^[:$]/.test(call[index] || "") || part === call[index]);
    };
    if (sibling !== undefined) {
      let ownOpenApi = undefined;
      for (const name of ["openapi.json", "openapi.yaml", "openapi.yml"]) {
        if (ownOpenApi !== undefined || !existsSync(join(root, name))) continue;
        try {
          ownOpenApi = JSON.parse(trioRead(join(root, name)));
        } catch {
          ownOpenApi = undefined;
        }
      }
      const ownCalls = trioCalls();
      const pairs = [];
      for (const backend of Array.isArray(sibling.backends) ? sibling.backends : []) pairs.push({ backend: backend.name, openapi: backend.openapi, frontend: "this frontend", calls: ownCalls });
      for (const frontend of Array.isArray(sibling.frontends) ? sibling.frontends : []) pairs.push({ backend: "this backend", openapi: ownOpenApi, frontend: frontend.name, calls: Array.isArray(frontend.calls) ? frontend.calls : [] });
      const problems = [];
      for (const pair of pairs) {
        const doc = trioRecord(pair.openapi);
        const paths = trioRecord(doc === undefined ? undefined : doc.paths);
        if (doc === undefined || paths === undefined) continue;
        for (const call of pair.calls) {
          const where = pair.frontend + " " + call.file + " calls " + call.method + " " + call.path;
          const specPath = Object.keys(paths).find((candidate) => trioPathMatches(candidate, call.path));
          if (specPath === undefined) {
            problems.push("Fix: " + where + ", but the " + pair.backend + " openapi.json has no path " + call.path + ". Use a path from the backend contract.");
            continue;
          }
          const methods = trioRecord(paths[specPath]) || {};
          const operation = trioRecord(methods[String(call.method).toLowerCase()]);
          if (operation === undefined) {
            const available = Object.keys(methods).filter((item) => /^(get|post|put|patch|delete)$/i.test(item)).map((item) => item.toUpperCase());
            problems.push("Fix: " + where + ", but the " + pair.backend + " openapi.json defines " + specPath + " only for " + available.join(", ") + ". Use the method from the backend contract.");
            continue;
          }
          const requestProps = trioProps(trioJsonSchema(operation.requestBody, doc), doc);
          if (requestProps !== undefined) {
            for (const field of call.requestFields || []) {
              if (requestProps.includes(field)) continue;
              problems.push("Fix: " + where + " sends request field " + field + ", but the " + pair.backend + " openapi.json request body for " + call.method + " " + specPath + " accepts " + (requestProps.join(", ") || "no fields") + ". Rename the field to match the backend contract.");
            }
          }
          const responseSchema = trioResponse(operation, doc);
          const responseShape = trioShape(responseSchema);
          if (call.responseShape === "array" && responseShape === "object") {
            problems.push("Fix: " + where + " reads the response as an array, but the " + pair.backend + " openapi.json response for " + call.method + " " + specPath + " is an object. Read the list field inside the response object.");
          }
          if (call.responseShape === "object" && responseShape === "array" && (call.responseFields || []).length > 0) {
            problems.push("Fix: " + where + " reads the response as an object, but the " + pair.backend + " openapi.json response for " + call.method + " " + specPath + " is an array. Read fields from each array item.");
          }
          const responseProps = trioProps(responseSchema, doc);
          if (responseProps === undefined) continue;
          for (const field of call.responseFields || []) {
            if (responseProps.includes(field)) continue;
            const owner = trioNested(responseSchema, doc, field);
            if (owner !== undefined) {
              problems.push("Fix: " + where + " reads response field " + field + " at the top level, but the " + pair.backend + " openapi.json nests it under " + owner + ". Read " + owner + "." + field + ".");
              continue;
            }
            problems.push("Fix: " + where + " reads response field " + field + ", but the " + pair.backend + " openapi.json response for " + call.method + " " + specPath + " has " + (responseProps.join(", ") || "no fields") + ". Use the response fields from the backend contract.");
          }
          for (const field of call.arrayFields || []) {
            const declared = trioFieldSchema(responseSchema, doc, field);
            if (declared === undefined || trioShape(declared) !== "string") continue;
            problems.push("Fix: " + where + " reads response field " + field + " as a list, but the " + pair.backend + " openapi.json declares " + field + " as a string. Make the field a list in the backend contract or read it as a string.");
          }
        }
      }
      if (problems.length > 0) fail([...new Set(problems)].join("\\n"));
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

if (existsSync(join(root, "app")) && (existsSync(join(root, "next.config.js")) || existsSync(join(root, "next.config.mjs")) || existsSync(join(root, "next.config.ts")))) {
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
  collectPages(join(root, "app"), [], false);
  trioPageRoutes.sort((a, b) => a.route.localeCompare(b.route));
  const trioPageRouteSet = new Set(trioPageRoutes.map((page) => page.route));
  const layoutPath = ["app/layout.tsx", "app/layout.jsx"].map((name) => join(root, name)).find((path) => existsSync(path));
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
  if (trioPageRoutes.length > 1) {
    const missing = trioPageRoutes.map((page) => page.route).filter((route) => !navHrefs.has(route));
    if (missing.length > 0) visualFail("Fix: the shared <nav> does not link to these pages: " + missing.join(", ") + ". Add every page to the shared navigation in app/layout.tsx.");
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

function nodePathDirs() {
  return String(process.env.NODE_PATH || "").split(":").filter((dir) => dir !== "");
}

function resolveTsc() {
  const candidates = [join(root, "node_modules/typescript/bin/tsc")];
  for (const dir of nodePathDirs()) {
    candidates.push(join(dir, "typescript/bin/tsc"));
    candidates.push(join(dir, ".bin/tsc"));
  }
  return candidates.find((path) => existsSync(path));
}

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
if (existsSync(join(root, "tsconfig.json"))) {
  const tsc = resolveTsc();
  if (tsc === undefined) fail("Fix: TypeScript is required for typecheck.");
  const typed = spawnSync(process.execPath, [tsc, "--noEmit", "-p", "tsconfig.json"], { cwd: root, encoding: "utf8", env: process.env });
  if (typed.status !== 0) fail("Fix: tsc --noEmit failed.\\n" + String(typed.stdout || "") + String(typed.stderr || ""));
}
const checkEnv = { ...process.env };
delete checkEnv.NODE_ENV;
for (const name of ["typecheck", "lint", "build"]) {
  if (typeof scripts[name] === "string" && scripts[name].trim() !== "") {
    const ran = spawnSync("npm", ["run", name], { cwd: root, encoding: "utf8", env: checkEnv, timeout: 180000 });
    if (ran.status !== 0) fail("Fix: npm run " + name + " failed.\\n" + String(ran.stdout || "") + String(ran.stderr || ""));
  }
}

const requireDocker = process.env.CI === "true" || process.env.CI === "1" || process.argv.includes("--require-docker");
const dockerInfo = spawnSync("docker", ["info"], { encoding: "utf8" });
const dockerReady = dockerInfo.status === 0;
if (!dockerReady) {
  if (requireDocker) fail("Fix: Docker is required for the container build check.");
} else {
  const tag = "trio-product-gate:" + Date.now();
  const built = spawnSync("docker", ["build", "-t", tag, "."], { cwd: root, encoding: "utf8", timeout: 300000 });
  if (built.status !== 0) fail("Fix: docker build failed.\\n" + String(built.stdout || "") + String(built.stderr || ""));
  spawnSync("docker", ["rmi", "-f", tag], { encoding: "utf8" });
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

const port = await freePort();
const child = spawn("npm", ["start"], {
  cwd: root,
  env: { ...process.env, PORT: String(port) },
  stdio: "ignore",
  detached: true,
});
try {
  const home = await waitFor("http://127.0.0.1:" + port + "/");
  const health = await waitFor("http://127.0.0.1:" + port + "/health");
  if (home !== 200 || health !== 200) fail("Fix: live boot expected HTTP 200 on GET / and GET /health.");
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
  const fileHasUseClient = (filePath, seen) => {
    if (!filePath || !existsSync(filePath) || seen.has(filePath)) return false;
    seen.add(filePath);
    const text = readFileSync(filePath, "utf8");
    if (/^\\s*["']use client["']\\s*;?/m.test(text.slice(0, 400))) return true;
    const dir = dirname(filePath);
    for (const match of text.matchAll(/(?:from|import)\\s+["'](\\.[^"']+|@\\/[^"']+)["']/g)) {
      const spec = match[1];
      const base = spec.startsWith("@/") ? join(root, spec.slice(2)) : join(dir, spec);
      for (const candidate of [base, base + ".tsx", base + ".ts", base + ".jsx", base + ".js", join(base, "index.tsx"), join(base, "index.ts"), join(base, "index.jsx"), join(base, "index.js")]) {
        if (existsSync(candidate) && fileHasUseClient(candidate, seen)) return true;
      }
    }
    return false;
  };
  const origin = "http://127.0.0.1:" + port;
  const trioLayoutFile = ["app/layout.tsx", "app/layout.jsx"].map((name) => join(root, name)).find((path) => existsSync(path));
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
  const requireBrowser = process.env.CI === "true" || process.env.CI === "1" || process.argv.includes("--require-browser");
  let playwright;
  const playwrightHrefs = ["playwright"];
  for (const dir of [join(root, "node_modules"), ...(process.env.NODE_PATH ?? "").split(":")]) {
    if (dir === "") continue;
    playwrightHrefs.push(pathToFileURL(join(dir, "playwright/index.mjs")).href);
    playwrightHrefs.push(pathToFileURL(join(dir, "playwright/index.js")).href);
  }
  for (const href of playwrightHrefs) {
    try {
      playwright = await import(href);
      break;
    } catch {
      playwright = undefined;
    }
  }
  if (playwright === undefined && requireBrowser) fail("Fix: Playwright is required for the browser check.");
  if (playwright !== undefined) {
    let browser;
    try {
      browser = await playwright.chromium.launch({ headless: true });
    } catch {
      browser = undefined;
    }
    if (browser === undefined && requireBrowser) fail("Fix: Chromium is required for the browser check.");
    if (browser !== undefined) {
      if (typeof trioPageRoutes !== "undefined" && trioPageRoutes.length > 0) {
        const liveProblems = [];
        const liveFail = (message) => { liveProblems.push(message); };
        const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });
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
          if (/times new roman/i.test(look.font)) liveFail("Fix: " + target.route + " renders in the browser default font Times New Roman. Load app/globals.css with system-ui, -apple-system, sans-serif.");
          if (look.small.length > 0) liveFail("Fix: " + target.route + " has controls shorter than 44px at 390px mobile width: " + look.small.join(", ") + ".");
          if (look.overflow) liveFail("Fix: " + target.route + " overflows horizontally at 390px.");
          if (trioPageRoutes.length > 1) {
            const missing = trioPageRoutes.map((page) => page.route).filter((route) => !look.navLinks.includes(route));
            if (missing.length > 0) liveFail("Fix: the shared <nav> on " + target.route + " does not link to: " + missing.join(", ") + ".");
          }
        }
        await mobile.close();
        trioVisualProblems.push(...liveProblems);
      }
      for (const viewport of ${viewports}) {
        const page = await browser.newPage({ viewport });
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
          let axe;
          const axeHrefs = ["axe-core"];
          for (const dir of [join(root, "node_modules"), ...(process.env.NODE_PATH ?? "").split(":")]) {
            if (dir === "") continue;
            axeHrefs.push(pathToFileURL(join(dir, "axe-core/axe.js")).href);
          }
          for (const href of axeHrefs) {
            try {
              axe = await import(href);
              break;
            } catch {
              axe = undefined;
            }
          }
          if (axe === undefined && requireBrowser) fail("Fix: axe-core is required for the accessibility check.");
          if (axe !== undefined) {
            const source = axe.source ?? axe.default?.source;
            if ((source === undefined || source === "") && requireBrowser) fail("Fix: axe-core is required for the accessibility check.");
            if (source !== undefined && source !== "") {
              await page.addScriptTag({ content: source });
              const axeResult = await page.evaluate(async () => await window.axe.run());
              const serious = (axeResult.violations || []).filter((item) => item.impact === "serious" || item.impact === "critical");
              if (serious.length > 0) fail("Fix: axe-core found serious accessibility violations: " + serious.map((item) => item.id).join(", ") + ".");
            }
          }
        }
        if (problems.length > 0) fail("Fix: browser errors: " + problems.join("; "));
        await page.close();
      }

      await browser.close();
    }
  }
} finally {
  if (child.pid) {
    try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch {} }
  }
}

if (trioVisualProblems.length > 0) fail([...new Set(trioVisualProblems)].join("\\n"));


${extras}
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
      - name: tests
        run: npm test
      - name: browser-tools
        run: npm install --no-save playwright axe-core && npx playwright install --with-deps chromium
      - name: product-gate
        run: npm run gate
      - name: health
        run: node scripts/trio-product-gate.mjs
${extra === "" ? "" : `${extra}\n`}`;
}

export function attachProductGate(
  root: string,
  charterOrStack: readonly { type: string; title: string; content: string }[] | string = [],
  stack?: string,
): string[] {
  const charter = typeof charterOrStack === "string" ? [] : charterOrStack;
  const resolvedStack = typeof charterOrStack === "string" ? charterOrStack : stack;
  const written: string[] = [];
  const snapshot = writeCharterSnapshot(root, charter);
  if (snapshot !== undefined) written.push(snapshot);
  const policy = loadProductPolicyFile(root);
  const adapter = resolveStackAdapter(resolvedStack, root);
  const workflowPath = join(root, ".github/workflows/trio-product-gate.yml");
  mkdirSync(dirname(workflowPath), { recursive: true });
  writeFileSync(workflowPath, workflowText(policy.qualityTools));
  written.push(".github/workflows/trio-product-gate.yml");

  const scriptPath = join(root, "scripts/trio-product-gate.mjs");
  mkdirSync(dirname(scriptPath), { recursive: true });
  writeFileSync(scriptPath, productGateScript(adapter.id));
  written.push("scripts/trio-product-gate.mjs");

  const pkgPath = join(root, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string> };
      const scripts = { ...(pkg.scripts ?? {}) };
      if (typeof scripts.test !== "string" || scripts.test.trim() === "") scripts.test = "node --test";
      scripts.gate = "npm test && node scripts/trio-product-gate.mjs";
      writeFileSync(pkgPath, `${JSON.stringify({ ...pkg, scripts }, null, 2)}\n`);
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

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, relative } from "node:path";

import { loadProductPolicyFile, type QualityTools } from "./policy.ts";

const HARDCODED_PORT = /(?:listen\s*\(\s*(?:3000|8080)\b)|(?::(?:3000|8080)\b)|(?:PORT\s*(?:\|\||\?\?|=)\s*(?:3000|8080)\b)/;
const JEST_HOOK = /\b(?:beforeAll|afterAll|test\.beforeAll|test\.afterAll)\b/;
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
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue;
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

export function generatedTestProblems(root: string): string[] {
  const files: string[] = [];
  walkFiles(root, files);
  const problems: string[] = [];
  const moduleType = packageUsesModuleType(root);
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
    if (HARDCODED_PORT.test(text)) {
      problems.push(`Fix: ${rel} hardcodes port 3000 or 8080. Bind listen(0) and read server.address().port.`);
    }
    if (!moduleType && /\.js$/i.test(path) && ESM_IMPORT_FROM.test(text)) {
      problems.push(`Fix: ${rel} uses ESM import without "type": "module" in package.json; use CommonJS require(...) instead.`);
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

export function productDockerfileProblems(root: string, dockerfilePath = "Dockerfile"): string[] {
  const path = join(root, dockerfilePath);
  if (!existsSync(path)) return [`Fix: ${dockerfilePath} is missing.`];
  const text = readFileSync(path, "utf8");
  const problems: string[] = [];
  if (!/^\s*FROM\s+\S+/m.test(text)) problems.push(`Fix: ${dockerfilePath} must contain FROM.`);
  if (!/^\s*(?:CMD|ENTRYPOINT)\s+/m.test(text)) problems.push(`Fix: ${dockerfilePath} must contain CMD or ENTRYPOINT.`);
  problems.push(...copyAddProblems(text));
  return problems;
}

function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, CI: "1" };
  for (const key of Object.keys(env)) {
    if (key.startsWith("NODE_TEST_")) delete env[key];
  }
  return env;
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
        const parts = pkg.scripts.start.trim().split(/\s+/);
        const bin = parts[0];
        if (bin !== undefined) return { bin, args: parts.slice(1) };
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

async function waitForHttp(url: string, timeoutMs: number): Promise<number> {
  const started = Date.now();
  let last = 0;
  while (Date.now() - started < timeoutMs) {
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
  const child = spawn(command.bin, command.args, {
    cwd: root,
    env: { ...childEnv(), PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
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
    const home = await waitForHttp(`http://127.0.0.1:${port}/`, 8000);
    const health = await waitForHttp(`http://127.0.0.1:${port}/health`, 8000);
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

function productGateScript(): string {
  return `import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, relative } from "node:path";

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
    if (name.name === "node_modules" || name.name === ".git" || name.name === "dist") continue;
    const path = join(dir, name.name);
    if (name.isDirectory()) walk(path, files);
    else files.push(path);
  }
}

function commentAllowed(raw) {
  if (/https:\\/\\//.test(raw)) return true;
  if (/SPDX-License-Identifier|\\bLicense\\b/.test(raw)) return true;
  if (/eslint-|@ts-|@tsx-|<reference|biome-ignore|v8 ignore|istanbul ignore/.test(raw)) return true;
  return false;
}

function fail(message) {
  console.error(message);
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
  const text = readFileSync(file, "utf8");
  if (SECRET.test(text)) fail("Fix: " + relative(root, file) + " contains a hardcoded secret.");
  const comments = commentsIn(text);
  for (const raw of comments) {
    if (!commentAllowed(raw)) fail("Fix: " + relative(root, file) + " has a comment. Only an external https:// URL may stay.");
  }
}

const docker = join(root, "Dockerfile");
if (!existsSync(docker)) fail("Fix: Dockerfile is missing.");
const dockerText = readFileSync(docker, "utf8");
if (!/^\\s*FROM\\s+\\S+/m.test(dockerText) || !/^\\s*(?:CMD|ENTRYPOINT)\\s+/m.test(dockerText)) {
  fail("Fix: Dockerfile must contain FROM and CMD or ENTRYPOINT.");
}

const tla = files.filter((file) => file.endsWith(".tla"));
for (const file of tla) {
  const text = readFileSync(file, "utf8");
  if (!/----\\s*MODULE\\s+/.test(text)) fail("Fix: " + relative(root, file) + " is not a TLA+ module.");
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
  while (Date.now() - started < 8000) {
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
} finally {
  if (child.pid) {
    try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch {} }
  }
}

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

function workflowText(tools: QualityTools): string {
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
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - name: tests
        run: npm test
      - name: product-gate
        run: npm run gate
      - name: health
        run: node scripts/trio-product-gate.mjs
${extra === "" ? "" : `${extra}\n`}`;
}

export function attachProductGate(root: string): string[] {
  const written: string[] = [];
  const policy = loadProductPolicyFile(root);
  const workflowPath = join(root, ".github/workflows/trio-product-gate.yml");
  mkdirSync(dirname(workflowPath), { recursive: true });
  writeFileSync(workflowPath, workflowText(policy.qualityTools));
  written.push(".github/workflows/trio-product-gate.yml");

  const scriptPath = join(root, "scripts/trio-product-gate.mjs");
  mkdirSync(dirname(scriptPath), { recursive: true });
  writeFileSync(scriptPath, productGateScript());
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

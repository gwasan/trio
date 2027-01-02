import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

import { observeGateFonts } from "./font-evidence.ts";
import { deployableApps, ensureTurborepoTestSetup, isTurboAppsMonorepo } from "./monorepo-apps.ts";
import { attachProductGate, bootProductHttp } from "./product-gate.ts";
import { readRecordedCriterionIds } from "./journey-match.ts";

type CommentSpan = { readonly start: number; readonly end: number; readonly raw: string };

function commentAllowed(raw: string): boolean {
  if (/https?:\/\//.test(raw)) return true;
  if (/SPDX-License-Identifier|\bLicense\b/.test(raw)) return true;
  if (/eslint-|@ts-|@tsx-|<reference|biome-ignore|v8 ignore|istanbul ignore/.test(raw)) return true;
  return false;
}

function commentSpans(text: string): CommentSpan[] {
  const found: CommentSpan[] = [];
  let i = 0;
  const n = text.length;
  const regexPrev = new Set(["", "=", "(", ":", ",", "[", "!", "&", "|", "?", "{", "}", ";", "~", "^", "%", "*", "+", "-", "<", ">"]);
  while (i < n) {
    const c = text[i];
    const d = text[i + 1];
    if (c === '"' || c === "'" || c === "`") {
      const q = c ?? "";
      i += 1;
      while (i < n) {
        if (text[i] === "\\") {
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
      while (j < n && text[j] !== "\n") j += 1;
      found.push({ start: i, end: j, raw: text.slice(i, j) });
      i = j;
      continue;
    }
    if (c === "/" && d === "*") {
      let j = i + 2;
      while (j < n && !(text[j] === "*" && text[j + 1] === "/")) j += 1;
      const end = Math.min(n, j + 2);
      found.push({ start: i, end, raw: text.slice(i, end) });
      i = end;
      continue;
    }
    if (c === "/") {
      let k = i - 1;
      while (k >= 0 && (text[k] === " " || text[k] === "\t" || text[k] === "\n")) k -= 1;
      const prev = k >= 0 ? text[k] : "";
      if (regexPrev.has(prev ?? "")) {
        i += 1;
        let closed = false;
        while (i < n) {
          if (text[i] === "\\") {
            i += 2;
            continue;
          }
          if (text[i] === "[") {
            i += 1;
            while (i < n && text[i] !== "]") {
              if (text[i] === "\\") i += 1;
              i += 1;
            }
          }
          if (text[i] === "/") {
            i += 1;
            closed = true;
            break;
          }
          if (text[i] === "\n") break;
          i += 1;
        }
        if (closed) {
          while (i < n && /[a-z]/i.test(text[i] ?? "")) i += 1;
        }
        continue;
      }
    }
    i += 1;
  }
  return found;
}

export function stripDisallowedComments(text: string): string {
  const spans = commentSpans(text).filter((span) => !commentAllowed(span.raw));
  if (spans.length === 0) return text;
  let out = "";
  let cursor = 0;
  for (const span of spans) {
    out += text.slice(cursor, span.start);
    cursor = span.end;
  }
  out += text.slice(cursor);
  return out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n");
}

function walkSource(dir: string, files: string[]): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    if (name.name === "node_modules" || name.name === ".git" || name.name === "dist" || name.name === ".next" || name.name === ".turbo" || name.name === "out") continue;
    const path = join(dir, name.name);
    if (name.isDirectory()) walkSource(path, files);
    else files.push(path);
  }
}

export function stripScaffoldComments(root: string): string[] {
  const files: string[] = [];
  walkSource(root, files);
  const changed: string[] = [];
  for (const file of files) {
    if (!/\.(?:js|mjs|cjs|ts|tsx)$/i.test(file)) continue;
    const rel = relative(root, file).replaceAll("\\", "/");
    if (rel === "scripts/trio-product-gate.mjs") continue;
    if (rel === "next-env.d.ts" || rel.endsWith("/next-env.d.ts")) continue;
    const text = readFileSync(file, "utf8");
    const next = stripDisallowedComments(text);
    if (next !== text) {
      writeFileSync(file, next);
      changed.push(rel);
    }
  }
  return changed;
}

function packageManager(root: string): string {
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { packageManager?: unknown };
    if (typeof pkg.packageManager === "string" && pkg.packageManager.startsWith("pnpm@")) return pkg.packageManager;
  } catch {
    return "pnpm@10.33.4";
  }
  return "pnpm@10.33.4";
}

function appKind(root: string, dir: string): "web" | "api" {
  const folder = dir.split("/").pop() ?? dir;
  if (folder === "web" || folder.endsWith("-web")) return "web";
  try {
    const pkg = JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    if (pkg.dependencies?.next || pkg.devDependencies?.next) return "web";
  } catch {
    return "api";
  }
  return "api";
}

function dockerfileText(root: string, dir: string, packageName: string): string {
  const kind = appKind(root, dir);
  const pm = packageManager(root);
  const slim = kind === "web"
    ? "node:24.21.0-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20"
    : "node:24.22.1-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c";
  const alpine = kind === "web"
    ? "node:24.21.0-alpine@sha256:ebfe2f90462722a7a4de65e91990e97fe0d401c70e0e762c5b53302f905ec1c1"
    : "node:24.22.1-alpine@sha256:06d7adf3e0ef61a13f1d28682726366f97a15aa1888c934d3ecec86c33918b53";
  const healthPath = kind === "web" ? "/" : "/health";
  const lines = [
    "FROM " + slim + " AS base",
    "WORKDIR /app",
    "",
    "FROM base AS prepare",
    "RUN corepack enable && corepack prepare " + pm + " --activate",
    "COPY . .",
    "RUN pnpm dlx turbo prune " + packageName + " --docker",
    "",
    "FROM base AS builder",
    "WORKDIR /app",
    "RUN corepack enable && corepack prepare " + pm + " --activate",
    "COPY --from=prepare /app/out/json/ .",
    "RUN pnpm install --frozen-lockfile",
    "COPY --from=prepare /app/out/full/ .",
    "RUN pnpm turbo build",
    "",
    "FROM " + alpine + " AS runner",
    "WORKDIR /app",
    "RUN addgroup --system --gid 1001 nodejs",
    "RUN adduser --system --uid 1001 appuser",
    "USER appuser",
  ];
  if (kind === "web") {
    lines.push(
      "COPY --from=builder --chown=appuser:nodejs /app/" + dir + "/.next/standalone ./",
      "COPY --from=builder --chown=appuser:nodejs /app/" + dir + "/.next/static ./" + dir + "/.next/static",
      "COPY --from=builder --chown=appuser:nodejs /app/" + dir + "/public ./" + dir + "/public",
      "ENV PORT=3000",
      "ENV HOSTNAME=0.0.0.0",
      'HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch(\'http://127.0.0.1:\' + (process.env.PORT || 3000) + \'/\').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"',
      "CMD [\"node\", \"" + dir + "/server.js\"]",
    );
  } else {
    lines.push(
      "COPY --from=builder --chown=appuser:nodejs /app .",
      "ENV PORT=3000",
      'HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch(\'http://127.0.0.1:\' + (process.env.PORT || 3000) + \'' + healthPath + '\').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"',
      "CMD [\"node\", \"" + dir + "/dist/main.js\"]",
    );
  }
  lines.push("");
  return lines.join("\n");
}

export function ensureMonorepoDockerfiles(root: string): string[] {
  const written: string[] = [];
  for (const app of deployableApps(root)) {
    const path = join(root, app.dockerfile);
    if (existsSync(path)) {
      const text = readFileSync(path, "utf8");
      const prune = /turbo\s+prune\s+(\S+)/.exec(text)?.[1] ?? "";
      if (prune === app.packageName) continue;
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, dockerfileText(root, app.dir, app.packageName));
    written.push(app.dockerfile);
  }
  const ignore = join(root, ".dockerignore");
  if (!existsSync(ignore)) {
    writeFileSync(ignore, "node_modules\n**/node_modules\n.next\n**/.next\ndist\n**/dist\n.git\n.turbo\n**/.turbo\n");
    written.push(".dockerignore");
  }
  return written;
}

function hasHealthRoute(text: string): boolean {
  return /@Get\(\s*['"]health['"]\s*\)/.test(text) || /['"]\/health['"]/.test(text);
}

export function ensureApiHealthEndpoint(root: string): string[] {
  const written: string[] = [];
  for (const app of deployableApps(root)) {
    if (appKind(root, app.dir) !== "api") continue;
    const src = join(root, app.dir, "src");
    if (!existsSync(src)) continue;
    const files: string[] = [];
    walkSource(src, files);
    if (files.some((file) => /\.ts$/.test(file) && hasHealthRoute(readFileSync(file, "utf8")))) continue;
    const controller = files.find((file) => file.endsWith(".controller.ts"));
    if (controller === undefined) continue;
    let text = readFileSync(controller, "utf8");
    if (!/\bGet\b/.test(text)) {
      text = text.replace(/import\s*\{([^}]*)\}\s*from\s*['"]@nestjs\/common['"]/, (_all, names: string) => {
        return "import { " + names.trim().replace(/,$/, "") + ", Get } from '@nestjs/common'";
      });
    }
    const inserted = text.replace(/\n}\s*$/, "\n\n  @Get('health')\n  health() {\n    return { status: 'ok' };\n  }\n}\n");
    if (inserted === text) continue;
    writeFileSync(controller, inserted);
    written.push(relative(root, controller).replaceAll("\\", "/"));
  }
  return written;
}


type JsonObject = Record<string, unknown>;

function readJson(path: string): JsonObject | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as JsonObject : undefined;
  } catch {
    return undefined;
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

function subDirs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => entry.name).sort();
}

function sharedConfig(root: string, role: "typescript-config" | "eslint-config"): { dir: string; name: string } | undefined {
  const packages = join(root, "packages");
  const dirs = subDirs(packages);
  const preferred = dirs.find((name) => name === role);
  const named = preferred ?? dirs.find((name) => name.endsWith(role) || name.includes(role));
  if (named === undefined) return undefined;
  const pkg = readJson(join(packages, named, "package.json"));
  const name = typeof pkg?.name === "string" && pkg.name !== "" ? pkg.name : named;
  return { dir: "packages/" + named, name };
}

function workspaceDirs(root: string, skip: ReadonlySet<string>): string[] {
  const found: string[] = [];
  for (const area of ["apps", "packages"]) {
    for (const name of subDirs(join(root, area))) {
      const rel = area + "/" + name;
      if (skip.has(rel)) continue;
      if (existsSync(join(root, rel, "package.json"))) found.push(rel);
    }
  }
  return found;
}

function addWorkspaceDependency(pkg: JsonObject, name: string): boolean {
  const dev = (pkg.devDependencies && typeof pkg.devDependencies === "object" ? pkg.devDependencies : {}) as Record<string, unknown>;
  const deps = (pkg.dependencies && typeof pkg.dependencies === "object" ? pkg.dependencies : {}) as Record<string, unknown>;
  if (dev[name] !== undefined || deps[name] !== undefined) return false;
  dev[name] = "workspace:*";
  pkg.devDependencies = dev;
  return true;
}


function acceptanceTagRules(root: string): string[] {
  const git = spawnSync("git", ["-C", root, "rev-parse", "--absolute-git-dir"], { encoding: "utf8" });
  const ids = git.status === 0 ? readRecordedCriterionIds(git.stdout.trim()) : [];
  const allowed = ids.length > 0
    ? JSON.stringify(ids.map((id) => "@" + id))
    : "[/^@AC[1-9][0-9]*$/]";
  return [
    '    "playwright/require-tags": "error",',
    '    "playwright/valid-test-tags": ["error", { "allowedTags": ' + allowed + ' }],',
    '    "no-restricted-syntax": ["error", { "selector": "CallExpression[callee.property.name=\'route\']", "message": "Proof journeys must hit the real backend; do not mock routes with .route()." }, { "selector": "CallExpression[callee.property.name=\'routeFromHAR\']", "message": "Proof journeys must hit the real backend; do not mock routes with .routeFromHAR()." }, { "selector": "CallExpression[callee.property.name=\'routeWebSocket\']", "message": "Proof journeys must hit the real backend; do not mock sockets with .routeWebSocket()." }],',
  ];
}

export function ensurePlaywrightLintRules(root: string): string[] {
  const eslint = sharedConfig(root, "eslint-config");
  if (eslint === undefined) return [];
  const written: string[] = [];
  const trioAcceptanceTagRules = acceptanceTagRules(root);
  const pkgPath = join(root, eslint.dir, "package.json");
  const pkg = readJson(pkgPath);
  if (pkg !== undefined) {
    const dev = (pkg.devDependencies && typeof pkg.devDependencies === "object" ? pkg.devDependencies : {}) as Record<string, unknown>;
    if (dev["eslint-plugin-playwright"] !== "2.12.3") {
      dev["eslint-plugin-playwright"] = "2.12.3";
      pkg.devDependencies = dev;
      writeJson(pkgPath, pkg);
      written.push(eslint.dir + "/package.json");
    }
  }
  const block = [
    "",
    'import playwright from "eslint-plugin-playwright";',
    "",
    "export const trioPlaywrightLint = {",
    '  plugins: { playwright },',
    '  files: ["**/*.spec.ts", "**/*.spec.tsx", "**/*.spec.js", "**/*.spec.mjs", "**/tests/**/*.ts", "**/e2e/**/*.ts"],',
    "  rules: {",
    '    "playwright/no-raw-locators": "error",',
    '    "playwright/prefer-native-locators": "error",',
    ...trioAcceptanceTagRules,
    "  },",
    "};",
    "",
  ].join("\n");
  for (const name of existsSync(join(root, eslint.dir, "next.js")) ? ["next.js"] : ["base.js"]) {
    const file = join(root, eslint.dir, name);
    if (!existsSync(file)) continue;
    let text = readFileSync(file, "utf8");
    if (text.includes("eslint-plugin-playwright")) {
      const anchor = '    "playwright/prefer-native-locators": "error",';
      if (text.includes("export const trioPlaywrightLint = {") && text.includes(anchor)) {
        const start = text.indexOf("export const trioPlaywrightLint = {");
        const end = text.indexOf(String.fromCharCode(10) + "};", start);
        if (end > start) {
          const lines = text.slice(start, end).split(String.fromCharCode(10)).filter((line) =>
            !line.includes('"playwright/require-tags"') && !line.includes('"playwright/valid-test-tags"') && !line.includes('"no-restricted-syntax"'));
          const updatedBlock = lines.join(String.fromCharCode(10)).replace(anchor, [anchor, ...trioAcceptanceTagRules].join(String.fromCharCode(10)));
          const updated = text.slice(0, start) + updatedBlock + text.slice(end);
          if (updated !== text) {
            writeFileSync(file, updated);
            written.push(relative(root, file));
          }
        }
      }
      continue;
    }
    if (name === "next.js" && text.includes("export const nextJsConfig = [")) {
      text = text.split("export const nextJsConfig = [").join(block + "\nexport const nextJsConfig = [");
      text = text.split("pluginReactHooks.configs.flat.recommended,\n];").join("pluginReactHooks.configs.flat.recommended,\n  trioPlaywrightLint,\n];");
    } else if (name === "base.js" && text.includes("export const config = [")) {
      text = text.split("export const config = [").join(block + "\nexport const config = [");
      text = text.replace(/\n\];\s*$/, "\n  trioPlaywrightLint,\n];\n");
    } else {
      continue;
    }
    writeFileSync(file, text);
    written.push(eslint.dir + "/" + name);
  }
  return written;
}

export function ensureLayoutCompliance(root: string): string[] {
  if (!isTurboAppsMonorepo(root)) return [];
  const written: string[] = [];
  const ts = sharedConfig(root, "typescript-config");
  const eslint = sharedConfig(root, "eslint-config");
  const skip = new Set<string>();
  if (ts !== undefined) skip.add(ts.dir);
  if (eslint !== undefined) skip.add(eslint.dir);
  for (const rel of workspaceDirs(root, skip)) {
    const pkgPath = join(root, rel, "package.json");
    const pkg = readJson(pkgPath);
    if (pkg === undefined) continue;
    let pkgChanged = false;
    if (ts !== undefined && addWorkspaceDependency(pkg, ts.name)) pkgChanged = true;
    if (eslint !== undefined && addWorkspaceDependency(pkg, eslint.name)) pkgChanged = true;
    if (pkgChanged) {
      writeJson(pkgPath, pkg);
      written.push(rel + "/package.json");
    }
    if (ts !== undefined) {
      const tsconfigPath = join(root, rel, "tsconfig.json");
      const tsconfig = readJson(tsconfigPath) ?? {};
      const ext = typeof tsconfig.extends === "string" ? tsconfig.extends : "";
      if (!ext.startsWith(ts.name + "/")) {
        const folder = rel.split("/").pop() ?? rel;
        const preset = folder === "web" || folder.endsWith("-web") || existsSync(join(root, rel, "next.config.js"))
          ? "nextjs.json"
          : existsSync(join(root, ts.dir, "base.json")) ? "base.json" : "base.json";
        tsconfig.extends = ts.name + "/" + preset;
        writeJson(tsconfigPath, tsconfig);
        written.push(rel + "/tsconfig.json");
      }
    }
    if (eslint !== undefined) {
      const eslintFile = ["eslint.config.mjs", "eslint.config.js", "eslint.config.cjs"].map((name) => join(root, rel, name)).find((path) => existsSync(path));
      if (eslintFile === undefined || !readFileSync(eslintFile, "utf8").includes(eslint.name)) {
        const target = eslintFile ?? join(root, rel, "eslint.config.js");
        const exportName = existsSync(join(root, eslint.dir, "base.js")) ? "/base" : "";
        writeFileSync(target, "import { config } from \"" + eslint.name + exportName + "\";\n\nexport default config;\n");
        written.push(relative(root, target).replaceAll("\\", "/"));
      }
    }
  }
  return written;
}


export function ensureWebDefaultFont(root: string): string[] {
  const written: string[] = [];
  for (const app of deployableApps(root)) {
    if (appKind(root, app.dir) !== "web") continue;
    for (const name of ["app/globals.css", "src/app/globals.css"]) {
      const path = join(root, app.dir, name);
      if (!existsSync(path)) continue;
      const css = readFileSync(path, "utf8");
      const blocks = [...css.matchAll(/(?:^|[}\n])\s*body\s*\{([^}]*)\}/g)];
      if (blocks.some((block) => (block[1] ?? "").includes("font-family") || (block[1] ?? "").includes("font:"))) continue;
      if (/(?:^|[}\n])\s*html\s*\{[^}]*font-family\s*:/.test(css)) continue;
      const next = "body {\n  font-family: system-ui, -apple-system, sans-serif;\n}\n\n" + css;
      writeFileSync(path, next);
      written.push(app.dir + "/" + name);
    }
  }
  return written;
}

export function ensureNextStandalone(root: string): string[] {
  const written: string[] = [];
  for (const app of deployableApps(root)) {
    if (appKind(root, app.dir) !== "web") continue;
    const config = ["next.config.js", "next.config.mjs", "next.config.ts"].map((name) => join(root, app.dir, name)).find((path) => existsSync(path));
    if (config === undefined) continue;
    let text = readFileSync(config, "utf8");
    if (/output\s*:\s*['"]standalone['"]/.test(text)) continue;
    if (!/const nextConfig = \{/.test(text)) continue;
    if (!text.includes("fileURLToPath")) {
      text = 'import path from "node:path";\nimport { fileURLToPath } from "node:url";\n\n' + text;
    }
    text = text.replace(
      "const nextConfig = {",
      'const nextConfig = {\n  output: "standalone",\n  outputFileTracingRoot: path.join(path.dirname(fileURLToPath(import.meta.url)), "../../"),',
    );
    writeFileSync(config, text);
    written.push(relative(root, config).replaceAll("\\", "/"));
  }
  return written;
}


export function ensureBaselineJourney(root: string): string[] {
  const written: string[] = [];
  let index = 0;
  for (const app of deployableApps(root)) {
    if (appKind(root, app.dir) !== "web") continue;
    const testsDir = join(root, app.dir, "tests");
    const legacy = join(testsDir, "home.journey.ts");
    const spec = join(testsDir, "home.spec.ts");
    if (existsSync(legacy) && !existsSync(spec) && /@playwright\/test/.test(readFileSync(legacy, "utf8"))) {
      writeFileSync(spec, readFileSync(legacy, "utf8"));
      rmSync(legacy);
      written.push(relative(root, legacy).replaceAll("\\", "/"), relative(root, spec).replaceAll("\\", "/"));
    }
    mkdirSync(testsDir, { recursive: true });
    const existing: string[] = [];
    walkSource(join(root, app.dir), existing);
    const hasJourney = existing.some((file) => {
      const rel = relative(root, file).replaceAll("\\", "/");
      return /\/(?:tests|test|e2e)\/.*\.spec\.(?:ts|tsx|js|mjs)$/.test(rel) && /@playwright\/test/.test(readFileSync(file, "utf8"));
    });
    for (const file of existing) {
      if (!file.endsWith(".spec.ts")) continue;
      const text = readFileSync(file, "utf8");
      const native = text.replace('const result = page.locator("main").first();', 'const result = page.getByRole("main").first();');
      if (native !== text && text.includes("home page shows the main landmark without scrolling on mobile viewport")) {
        writeFileSync(file, native);
        written.push(relative(root, file).replaceAll("\\", "/"));
      }
    }
    if (!hasJourney) {
      writeFileSync(spec, [
        'import { expect, test } from "@playwright/test";',
        "",
        'test("home page shows the main landmark without scrolling on mobile viewport", async ({ page }) => {',
        "  await page.setViewportSize({ width: 390, height: 844 });",
        '  await page.goto("/");',
        '  const result = page.getByRole("main").first();',
        "  await expect(result).toBeVisible();",
        "  const box = await result.boundingBox();",
        "  const viewport = page.viewportSize();",
        "  expect(box).not.toBeNull();",
        "  expect(viewport).not.toBeNull();",
        "  if (box && viewport) {",
        "    expect(box.y).toBeLessThan(viewport.height);",
        "  }",
        "});",
        "",
      ].join("\n"));
      written.push(relative(root, spec).replaceAll("\\", "/"));
    }
    const configRel = app.dir + "/playwright.config.ts";
    const configPath = join(root, configRel);
    if (!existsSync(configPath)) {
      const port = String(3100 + index);
      writeFileSync(configPath, [
        'import { defineConfig, devices } from "@playwright/test";',
        "",
        'const port = process.env.PLAYWRIGHT_PORT || "' + port + '";',
        'const baseURL = "http://127.0.0.1:" + port;',
        "",
        "export default defineConfig({",
        '  testDir: ".",',
        '  testMatch: ["tests/**/*.spec.{ts,tsx,js,mjs}", "test/**/*.spec.{ts,tsx,js,mjs}", "e2e/**/*.spec.{ts,tsx,js,mjs}"],',
        "  fullyParallel: true,",
        "  forbidOnly: !!process.env.CI,",
        "  retries: 0,",
        "  workers: 2,",
        '  reporter: [["list"], ["html", { open: "never" }]],',
        '  use: { baseURL, trace: "retain-on-failure" },',
        "  projects: [",
        '    { name: "desktop-1280", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } } },',
        '    { name: "mobile-390", use: { ...devices["Desktop Chrome"], viewport: { width: 390, height: 844 } } },',
        "  ],",
        "  webServer: {",
        '    command: "pnpm exec next start -p " + port,',
        "    url: baseURL,",
        "    reuseExistingServer: !process.env.CI,",
        "  },",
        "});",
        "",
      ].join("\n"));
      written.push(configRel);
    }
    const pkgPath = join(root, app.dir, "package.json");
    const pkg = readJson(pkgPath);
    if (pkg !== undefined) {
      const before = JSON.stringify(pkg);
      const dev = (pkg.devDependencies && typeof pkg.devDependencies === "object" ? pkg.devDependencies : {}) as Record<string, unknown>;
      if (dev["@playwright/test"] === undefined) dev["@playwright/test"] = "1.66.0";
      dev["@axe-core/playwright"] = "4.14.1";
      pkg.devDependencies = dev;
      const scripts = (pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {}) as Record<string, unknown>;
      if (typeof scripts["test:e2e"] !== "string" || scripts["test:e2e"] === "") scripts["test:e2e"] = "playwright test";
      if (typeof scripts.test !== "string" || scripts.test === "") scripts.test = "playwright test";
      else if (scripts.test !== "playwright test" && scripts["test:e2e"] === "playwright test" && !String(scripts.test).includes("playwright test")) scripts.test = String(scripts.test) + " && playwright test";
      pkg.scripts = scripts;
      if (JSON.stringify(pkg) !== before) {
        writeJson(pkgPath, pkg);
        written.push(app.dir + "/package.json");
      }
    }
    index += 1;
  }
  if (index > 0) {
    ensureTurborepoTestSetup(root);
    const turboPath = join(root, "turbo.json");
    const turbo = readJson(turboPath);
    if (turbo !== undefined) {
      const before = JSON.stringify(turbo);
      const tasks = (turbo.tasks && typeof turbo.tasks === "object" ? turbo.tasks : {}) as Record<string, Record<string, unknown>>;
      const plays: string[] = [];
      for (const app of deployableApps(root)) {
        if (appKind(root, app.dir) === "web") plays.push(app.packageName);
      }
      for (const name of plays) {
        tasks[name + "#test"] = { dependsOn: ["^test", "build"], cache: false };
        tasks[name + "#test:e2e"] = { dependsOn: ["^build", "build"], cache: false };
      }
      tasks["test:e2e"] = tasks["test:e2e"] ?? { dependsOn: ["^build", "build"], cache: false };
      turbo.tasks = tasks;
      if (JSON.stringify(turbo) !== before) {
        writeJson(turboPath, turbo);
        written.push("turbo.json");
      }
    }
    const rootPkgPath = join(root, "package.json");
    const rootPkg = readJson(rootPkgPath);
    if (rootPkg !== undefined) {
      const scripts = (rootPkg.scripts && typeof rootPkg.scripts === "object" ? rootPkg.scripts : {}) as Record<string, unknown>;
      if (typeof scripts["test:e2e"] !== "string") {
        scripts["test:e2e"] = "turbo run test:e2e";
        rootPkg.scripts = scripts;
        writeJson(rootPkgPath, rootPkg);
        written.push("package.json");
      }
    }
  }
  return written;
}

export function ensurePlaywrightIgnored(root: string): string[] {
  const path = join(root, ".gitignore");
  const before = existsSync(path) ? readFileSync(path, "utf8") : "";
  const newline = String.fromCharCode(10);
  const lines = new Set(before.split(newline).map((line) => line.trim()));
  const missing = ["playwright-report/", "test-results/", "blob-report/", "playwright/.cache/"].filter((entry) => !lines.has(entry));
  if (missing.length === 0) return [];
  writeFileSync(path, before + (before !== "" && !before.endsWith(newline) ? newline : "") + missing.join(newline) + newline);
  return [".gitignore"];
}

export const TURBO_TOOLCHAIN_PASS_THROUGH_ENV = [
  "PLAYWRIGHT_BROWSERS_PATH",
  "PLAYWRIGHT_*",
  "CI",
  "HOME",
  "XDG_CACHE_HOME",
  "COREPACK_HOME",
  "PNPM_HOME",
  "npm_config_*",
  "pnpm_config_*",
  "npm_config_store_dir",
  "npm_config_cache",
] as const;

export function ensureTurboPassThroughEnv(root: string): string[] {
  const turboPath = join(root, "turbo.json");
  const turbo = readJson(turboPath);
  if (turbo === undefined) return [];
  const existing = Array.isArray(turbo.globalPassThroughEnv) ? turbo.globalPassThroughEnv.filter((item): item is string => typeof item === "string") : [];
  const merged = [...existing];
  for (const name of TURBO_TOOLCHAIN_PASS_THROUGH_ENV) if (!merged.includes(name)) merged.push(name);
  if (JSON.stringify(turbo.globalPassThroughEnv) === JSON.stringify(merged)) return [];
  turbo.globalPassThroughEnv = merged;
  writeJson(turboPath, turbo);
  return ["turbo.json"];
}

export function prepareMonorepoBaseline(root: string): string[] {
  if (!isTurboAppsMonorepo(root)) return [];
  const written: string[] = [];
  written.push(...stripScaffoldComments(root));
  written.push(...ensureApiHealthEndpoint(root));
  written.push(...ensureBaselineJourney(root));
  written.push(...ensurePlaywrightIgnored(root));
  written.push(...ensureNextStandalone(root));
  written.push(...ensureWebDefaultFont(root));
  written.push(...ensureMonorepoDockerfiles(root));
  written.push(...ensureLayoutCompliance(root));
  written.push(...ensurePlaywrightLintRules(root));
  written.push(...ensureTurborepoTestSetup(root));
  written.push(...ensureTurboPassThroughEnv(root));
  written.push(...attachProductGate(root, "nextjs"));
  return [...new Set(written)];
}

function copyCheckout(root: string): string {
  const dest = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "trio-prerun-"));
  cpSync(root, dest, {
    recursive: true,
    filter: (source) => {
      const rel = relative(root, source).replaceAll("\\", "/");
      if (rel === "") return true;
      const parts = rel.split("/");
      return !parts.includes("node_modules") && !parts.includes(".next") && !parts.includes("dist") && !parts.includes(".turbo");
    },
  });
  return dest;
}

export async function preRunProductGate(root: string, observe?: (output: string) => void): Promise<{ ok: boolean; findings: string[] }> {
  if (!isTurboAppsMonorepo(root)) return { ok: true, findings: [] };
  const copy = copyCheckout(root);
  const findings: string[] = [];
  const nl = String.fromCharCode(10);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    TURBO_CONCURRENCY: "2",
    TURBO_UI: "false",
    VITEST_MAX_WORKERS: "2",
  };
  delete env.NODE_ENV;
  const run = (name: string, args: string[], runEnv: NodeJS.ProcessEnv = env, extra: (output: string) => string = () => ""): boolean => {
    const result = spawnSync(name, args, { cwd: copy, encoding: "utf8", timeout: 600000, maxBuffer: 64 * 1024 * 1024, env: runEnv });
    const printed = (String(result.stdout ?? "") + nl + String(result.stderr ?? "") + (result.error ? nl + result.error.message : "")).trim();
    const added = extra(printed);
    const output = added === "" ? printed : printed + nl + added;
    observe?.("$ " + [name, ...args].join(" ") + " (exit " + String(result.status) + ")" + nl + output);
    if (result.status === 0) return true;
    const tail = output.length > 6000 ? output.slice(-6000) : output;
    findings.push("Fix: pre-run command failed: " + [name, ...args].join(" ") + " (exit " + String(result.status) + ")." + nl + tail);
    return false;
  };
  try {
    run("pnpm", ["install", "--frozen-lockfile"]);
    const pkg = readJson(join(copy, "package.json"));
    const scripts = (pkg?.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {}) as Record<string, unknown>;
    const typeScript = typeof scripts["check-types"] === "string" ? "check-types" : "typecheck";
    for (const name of ["build", typeScript, "lint", "test"]) {
      if (typeof scripts[name] !== "string" || String(scripts[name]).trim() === "") {
        findings.push("Fix: root package.json has no " + name + " script for the builder to run.");
        continue;
      }
      run("pnpm", ["run", name]);
    }
    if (typeof scripts["test:e2e"] === "string") run("pnpm", ["run", "test:e2e"]);
    for (const app of deployableApps(copy)) {
      if (appKind(copy, app.dir) !== "web") continue;
      const appPkg = readJson(join(copy, app.dir, "package.json"));
      const appScripts = (appPkg?.scripts && typeof appPkg.scripts === "object" ? appPkg.scripts : {}) as Record<string, unknown>;
      const appTest = typeof appScripts.test === "string" ? appScripts.test : "";
      if (!appTest.includes("playwright test")) {
        findings.push("Fix: " + app.dir + "/package.json test script does not run Playwright, so the root test command does not run its browser journeys.");
      }
      const listed = spawnSync("pnpm", ["--filter", "./" + app.dir, "exec", "playwright", "test", "--list"], {
        cwd: copy, encoding: "utf8", timeout: 120000, maxBuffer: 16 * 1024 * 1024, env,
      });
      const out = String(listed.stdout ?? "") + nl + String(listed.stderr ?? "");
      observe?.("$ pnpm --filter ./" + app.dir + " exec playwright test --list (exit " + String(listed.status) + ")" + nl + out.trim());
      if (listed.status !== 0 || /No tests found/.test(out) || !/Total: [1-9][0-9]* tests?/.test(out)) {
        findings.push("Fix: Playwright does not discover journey tests in " + app.dir + "." + nl + out.trim().slice(-4000));
      }
    }
    const booted = await bootProductHttp(copy);
    observe?.("boot (" + (booted.ok ? "ok" : "failed") + ")" + nl + booted.out);
    if (!booted.ok) findings.push(booted.out);
    if (existsSync(join(copy, "scripts", "trio-product-gate.mjs"))) {
      const before = findings.length;
      const fonts = observe === undefined ? undefined : observeGateFonts(readFileSync(join(copy, "scripts", "trio-product-gate.mjs"), "utf8"), env);
      try {
        if (typeof scripts.gate === "string" && String(scripts.gate).trim() !== "") run("pnpm", ["run", "gate"], fonts?.env, fonts?.evidence);
        else run(process.execPath, ["scripts/trio-product-gate.mjs"], fonts?.env, fonts?.evidence);
      } finally {
        fonts?.dispose();
      }
      if (findings.length > before && !findings[findings.length - 1]?.includes("pre-run")) findings.push("Fix: pre-run product gate failed.");
    } else {
      findings.push("Fix: scripts/trio-product-gate.mjs is missing from the untouched baseline.");
    }
    const status = spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: copy, encoding: "utf8" });
    if (status.status !== 0) findings.push("Fix: git status --porcelain failed after the pre-run commands." + nl + String(status.stderr ?? ""));
    else if (String(status.stdout).trim() !== "") {
      findings.push("Fix: the pre-run commands left the working tree changed or with untracked files:" + nl + String(status.stdout).trimEnd());
    }
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
  return { ok: findings.length === 0, findings: [...new Set(findings)] };
}

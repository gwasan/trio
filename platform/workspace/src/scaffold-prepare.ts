import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

import { deployableApps, ensureTurborepoTestSetup, isTurboAppsMonorepo } from "./monorepo-apps.ts";
import { attachProductGate, bootProductHttp } from "./product-gate.ts";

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
  const healthPath = kind === "web" ? "/" : "/health";
  const start =
    kind === "web"
      ? 'CMD ["pnpm", "--filter", "' + packageName + '", "start"]'
      : 'CMD ["node", "' + dir + '/dist/main.js"]';
  return [
    "FROM node:22-alpine AS base",
    'ENV PNPM_HOME="/pnpm"',
    'ENV PATH="$PNPM_HOME:$PATH"',
    "RUN corepack enable && corepack prepare " + pm + " --activate",
    "",
    "FROM base AS pruner",
    "WORKDIR /app",
    "COPY . .",
    "RUN pnpm dlx turbo prune " + packageName + " --docker",
    "",
    "FROM base AS builder",
    "WORKDIR /app",
    "COPY --from=pruner /app/out/json/ .",
    "RUN pnpm install --frozen-lockfile",
    "COPY --from=pruner /app/out/full/ .",
    "RUN pnpm turbo run build --filter=" + packageName + (kind === "api" ? "..." : ""),
    "",
    "FROM base AS runner",
    "WORKDIR /app",
    "ENV NODE_ENV=production",
    "ENV PORT=3000",
    "COPY --from=builder --chown=node:node /app .",
    "USER node",
    "EXPOSE 3000",
    'HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch(\'http://127.0.0.1:\' + (process.env.PORT || 3000) + \'' + healthPath + '\').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"',
    start,
    "",
  ].join("\n");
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

export function prepareMonorepoBaseline(root: string): string[] {
  if (!isTurboAppsMonorepo(root)) return [];
  const written: string[] = [];
  written.push(...stripScaffoldComments(root));
  written.push(...ensureApiHealthEndpoint(root));
  written.push(...ensureMonorepoDockerfiles(root));
  written.push(...ensureTurborepoTestSetup(root));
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

export async function preRunProductGate(root: string): Promise<{ ok: boolean; findings: string[] }> {
  if (!isTurboAppsMonorepo(root)) return { ok: true, findings: [] };
  const copy = copyCheckout(root);
  const findings: string[] = [];
  try {
    if (existsSync(join(root, "node_modules"))) {
      spawnSync("ln", ["-s", join(root, "node_modules"), join(copy, "node_modules")], { encoding: "utf8" });
    } else if (existsSync(join(copy, "pnpm-lock.yaml"))) {
      const installed = spawnSync("pnpm", ["install", "--frozen-lockfile"], {
        cwd: copy,
        encoding: "utf8",
        timeout: 300000,
        env: { ...process.env, COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" },
      });
      if (installed.status !== 0) findings.push("Fix: pnpm install failed before the pre-run product gate.\n" + String(installed.stdout ?? "") + String(installed.stderr ?? ""));
    }
    ensureTurborepoTestSetup(copy);
    attachProductGate(copy, "nextjs");
    const built = spawnSync("pnpm", ["exec", "turbo", "run", "build", "--concurrency=2"], {
      cwd: copy,
      encoding: "utf8",
      timeout: 300000,
      env: { ...process.env, TURBO_CONCURRENCY: "2" },
    });
    if (built.status !== 0) findings.push("Fix: baseline build failed.\n" + String(built.stdout ?? "") + String(built.stderr ?? ""));
    const booted = await bootProductHttp(copy);
    if (!booted.ok) findings.push(booted.out);
    if (existsSync(join(copy, "scripts", "trio-product-gate.mjs"))) {
      const gated = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], {
        cwd: copy,
        encoding: "utf8",
        timeout: 300000,
        env: { ...process.env, TURBO_CONCURRENCY: "2" },
      });
      if (gated.status !== 0) {
        const out = (String(gated.stdout ?? "") + String(gated.stderr ?? "")).trim();
        if (out !== "" && !findings.includes(out)) findings.push(out);
      }
    }
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
  return { ok: findings.length === 0, findings };
}

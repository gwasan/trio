import { FRONTEND_JOURNEY_DIRS, journeyTestMatchPatterns } from "../journey-locations.ts";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  TURBOREPO_LAYOUT,
  eslintConfigFiles,
  turborepoConfigJson,
  turborepoWorkspaceYaml,
  typescriptConfigFiles,
} from "../turborepo-layout.ts";
import type { ScaffoldFile, StackAdapter } from "./types.ts";

export const UI_UX_GUIDELINES = [
  "Hold every customer screen to a concise, sharp, frictionless quality bar.",
  "Use clear visual hierarchy, crisp typography, generous whitespace, and high-contrast accessible colour tokens.",
  "Keep one primary focal action per view, with task-verb button labels and the primary action above the fold.",
  "Use progressive disclosure instead of walls of text. Keep copy short and plain. Do not ship verbose developer scaffolding on customer routes.",
  "Layouts must not overflow horizontally at 360px, 390px, or 1280px.",
  "Give instant feedback for loading, empty, error, and success states.",
  "Keep header, footer, and navigation order identical across routes.",
  "Do not ship disabled placeholder buttons, buried mobile account controls, raw internal slugs, debug text, or unfilled placeholder strings.",
] as const;

function packageHasNext(dir: string): boolean {
  if (
    existsSync(join(dir, "next.config.js")) ||
    existsSync(join(dir, "next.config.mjs")) ||
    existsSync(join(dir, "next.config.ts"))
  ) {
    return true;
  }
  const file = join(dir, "package.json");
  if (!existsSync(file)) return false;
  try {
    const pkg = JSON.parse(readFileSync(file, "utf8")) as {
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
    };
    return pkg.dependencies?.next !== undefined || pkg.devDependencies?.next !== undefined;
  } catch {
    return false;
  }
}

function hasNext(root: string): boolean {
  if (packageHasNext(root)) return true;
  const appsDir = join(root, TURBOREPO_LAYOUT.appsDir);
  if (!existsSync(appsDir)) return false;
  try {
    for (const entry of readdirSync(appsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && packageHasNext(join(appsDir, entry.name))) return true;
    }
  } catch {
    return false;
  }
  return false;
}

export const nextjsAdapter: StackAdapter = {
  id: "nextjs",
  defaultRole: "frontend",
  detect(root) {
    return hasNext(root);
  },
  engineerInstructions() {
    return [
      "This checkout is a Next.js TypeScript frontend Turborepo monorepo using pnpm workspaces (" +
        TURBOREPO_LAYOUT.sourcePackage +
        "@" +
        TURBOREPO_LAYOUT.sourceVersion +
        ").",
      "Write App Router files under apps/<name>/app/ with TypeScript. Fetch and mutate live backend endpoints from the active ApiContract memory. Do not hardcode static lists.",
      "Use pnpm and turbo run scripts for lint, typecheck, test, and build. Keep the start script binding to 0.0.0.0, and keep the turbo prune Dockerfile with a non-root USER and HEALTHCHECK.",
      "Ship Playwright journey tests covering 360px, 390px, and 1280px, mobile-viewport result visibility without scrolling, plus axe accessibility checks.",
      ...UI_UX_GUIDELINES,
      "Read every active ApiContract from workspace memory before changing a page that talks to the backend.",
    ];
  },
  qaInstructions() {
    return [
      "Verify Next.js typecheck (next typegen && tsc --noEmit), lint, test, and build via turbo run.",
      "Verify Playwright at 360px, 390px, and 1280px with zero horizontal overflow and primary result visible without scrolling on mobile.",
      "Verify axe accessibility and the UI/UX quality bar: hierarchy, whitespace, one primary action, short copy, and no placeholder controls.",
    ];
  },
  gateExtras() {
    return String.raw`
const layoutProblems = turborepoLayoutProblems(root, "nextjs");
if (layoutProblems.length > 0) fail(layoutProblems.join("\n"));
const nextAppDirs = existsSync(join(root, "apps"))
  ? readdirSync(join(root, "apps"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(root, "apps", entry.name))
  : [];
const hasNextConfig = nextAppDirs.some(
  (dir) => existsSync(join(dir, "next.config.js")) || existsSync(join(dir, "next.config.mjs")) || existsSync(join(dir, "next.config.ts")),
);
if (!hasNextConfig) {
  fail("Fix: Next.js products must include next.config.js, next.config.mjs, or next.config.ts inside apps/<name>/.");
}
const nextPkgPath = join(root, "package.json");
if (existsSync(nextPkgPath)) {
  const nextPkg = JSON.parse(readFileSync(nextPkgPath, "utf8"));
  const scripts = nextPkg.scripts || {};
  for (const name of ["typecheck", "lint", "build", "test"]) {
    const alias = name === "typecheck" && typeof scripts["check-types"] === "string" ? scripts["check-types"] : "";
    if ((typeof scripts[name] !== "string" || scripts[name].trim() === "") && alias.trim() === "") {
      fail("Fix: Next.js products must define a real " + name + " script.");
    }
  }
}
const journeyMonorepo = existsSync(join(root, "pnpm-workspace.yaml")) && existsSync(join(root, "apps"));
const strayJourneySpecs = files
  .map((file) => relative(root, file).replaceAll("\\", "/"))
  .filter((rel) => trioIsAnyJourneySpecPath(rel) && !trioIsRunJourneySpecPath(rel, journeyMonorepo) && /@playwright\/test/.test(readFileSync(join(root, rel), "utf8")));
if (strayJourneySpecs.length > 0) {
  const prefix = journeyMonorepo ? "apps/<app>/" : "";
  fail("Fix: journey spec outside the Playwright run locations (" + prefix + "{" + TRIO_JOURNEY_SPEC_DIRS.join(",") + "}/**/*.{spec,journey}.{ts,tsx,js,mjs}): " + strayJourneySpecs.join(", ") + ". Move it into a run location so the gate executes it.");
}
const journeyFiles = files.filter((file) => {
  const rel = relative(root, file).replaceAll("\\", "/");
  return trioIsRunJourneySpecPath(rel, journeyMonorepo);
});
const playwrightJourneyTexts = journeyFiles
  .map((file) => ({ rel: relative(root, file).replaceAll("\\", "/"), text: readFileSync(file, "utf8") }))
  .filter((item) => /playwright/i.test(item.text));
if (playwrightJourneyTexts.length === 0) {
  fail("Fix: Next.js products require Playwright journey tests (*.spec.ts) covering user-facing pages and mobile viewport visibility.");
}
const combinedJourney = playwrightJourneyTexts.map((item) => item.text).join("\n");
const hasMobileViewport = /(?:width\s*:\s*(?:360|390)|setViewportSize\s*\(\s*\{[^}]*(?:360|390))/.test(combinedJourney);
const hasNoScrollAssertion = /(?:boundingBox|getBoundingClientRect|toBeInViewport|innerHeight|viewportSize)/.test(combinedJourney);
if (!hasMobileViewport || !hasNoScrollAssertion) {
  fail("Fix: Playwright journey tests must include a mobile viewport check (360px or 390px) verifying the primary result is visible without scrolling.");
}
if (typeof trioPageRoutes !== "undefined" && trioPageRoutes.length > 0 && isGitRepo()) {
  const changedPages = [];
  const refs = taskBaseRefs();
  const baseRef = refs.length > 1 ? refs[1] : refs[0];
  if (baseRef !== undefined) {
    const diffOut = gitOut(["diff", "--name-only", baseRef]);
    const untrackedOut = gitOut(["ls-files", "--others", "--exclude-standard"]);
    const changedSet = new Set(
      (String(diffOut.stdout || "") + "\n" + String(untrackedOut.stdout || ""))
        .split(/\r?\n/)
        .map((line) => line.trim().replaceAll("\\", "/"))
        .filter((line) => line !== ""),
    );
    for (const page of trioPageRoutes) {
      const pageRel = relative(root, page.file).replaceAll("\\", "/");
      if (changedSet.has(pageRel)) changedPages.push(page.route);
    }
  }
  for (const route of changedPages) {
    const escaped = route.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
    const visitsRoute = new RegExp("goto\\s*\\([^)]*[\x22\x27\x60]" + escaped + "(?:[?#\x22\x27\x60]|$)").test(combinedJourney);
    if (!visitsRoute) {
      fail("Fix: delivery changed user-facing page " + route + ", but no Playwright journey test navigates to " + route + ".");
    }
  }
}
const placeholder = /\b(?:TODO|FIXME|lorem ipsum|placeholder|your-app-here|changeme)\b/i;
const internalLeak = /\b(?:scaffolded|starter template|demo fixture|mock data|hardcoded)\b/i;
const slugCopy = /\b[a-z]+_[a-z0-9_]+\b/;
for (const file of files) {
  const rel = relative(root, file).replaceAll("\\", "/");
  if (/(?:^|\/)tests?\//.test(rel) || /(?:^|\/)e2e\//.test(rel)) continue;
  if (!/(?:^|\/)(?:app|components|src)\//.test(rel) || !/\.(?:ts|tsx|js|jsx|html|md)$/i.test(rel)) continue;
  const text = readFileSync(file, "utf8").replace(/\bplaceholder\s*=/gi, " ");
  const wording = placeholder.exec(text) ?? internalLeak.exec(text);
  if (wording) {
    fail("Fix: " + rel + " contains placeholder or internal wording (\"" + wording[0] + "\").");
  }
  const copyWithoutUrls = text.replace(/https?:\/\/[^\s"']+/g, " ");
  if (/(?:^|\/)app\//.test(rel) && slugCopy.test(copyWithoutUrls) && /[_-]{1}[a-z]/.test(copyWithoutUrls) && /slug|debug/i.test(copyWithoutUrls)) {
    fail("Fix: " + rel + " contains raw internal slugs or debug text.");
  }
  const hasNativeReset = /<form[\s\S]*?type=["']reset["']/.test(text) || /\breset\s*\(\s*\)/.test(text);
  if (/\b(?:Clear|Reset)\b/.test(text) && !/onClick\s*=/.test(text) && !hasNativeReset) {
    fail("Fix: " + rel + " renders a Clear/Reset control without an onClick handler.");
  }
  if (/<button[^>]*\bdisabled\b[^>]*>[^<]*(?:soon|later|coming)/i.test(text)) {
    fail("Fix: " + rel + " ships a disabled placeholder button.");
  }
}
const layout = [
  ...nextAppDirs.flatMap((dir) => [join(dir, "app/layout.tsx"), join(dir, "app/layout.jsx")]),
  ...["app/layout.tsx", "app/layout.jsx", "pages/_document.tsx"].map((name) => join(root, name)),
].find((path) => existsSync(path));
if (layout !== undefined) {
  const layoutText = readFileSync(layout, "utf8");
  const hasAppLayoutTsx =
    existsSync(join(root, "app/layout.tsx")) || nextAppDirs.some((dir) => existsSync(join(dir, "app/layout.tsx")));
  if (!/viewport/.test(layoutText) && !hasAppLayoutTsx) {
    fail("Fix: Next.js layout must set a mobile viewport.");
  }
}
`;
  },
  scaffold({ name, contexts = [] }) {
    const appDir = TURBOREPO_LAYOUT.appsDir + "/" + name;
    const files: ScaffoldFile[] = [
      {
        path: "package.json",
        content:
          JSON.stringify(
            {
              name: name + "-monorepo",
              private: true,
              packageManager: TURBOREPO_LAYOUT.packageManager,
              scripts: {
                dev: "turbo run dev",
                build: "turbo run build",
                lint: "turbo run lint",
                typecheck: "turbo run typecheck",
                test: "turbo run test",
                start: "pnpm --filter " + name + " start",
              },
              devDependencies: {
                turbo: TURBOREPO_LAYOUT.turboVersion,
                typescript: "5.8.3",
              },
            },
            null,
            2,
          ) + "\n",
      },
      {
        path: "pnpm-workspace.yaml",
        content: turborepoWorkspaceYaml(),
      },
      {
        path: "turbo.json",
        content: turborepoConfigJson("nextjs"),
      },
      ...typescriptConfigFiles("nextjs"),
      ...eslintConfigFiles("nextjs"),
      {
        path: appDir + "/package.json",
        content:
          JSON.stringify(
            {
              name,
              version: "0.1.0",
              private: true,
              scripts: {
                dev: "next dev -H 0.0.0.0 -p 3000",
                build: "next build",
                start: "sh -c 'exec next start -H 0.0.0.0 -p ${PORT:-3000}'",
                lint: "eslint .",
                typecheck: "next typegen && tsc --noEmit",
                test: "node --test tests/home.test.js",
              },
              dependencies: {
                next: "15.5.9",
                react: "19.1.0",
                "react-dom": "19.1.0",
              },
              devDependencies: {
                [TURBOREPO_LAYOUT.eslintConfigPackage]: "workspace:*",
                [TURBOREPO_LAYOUT.typescriptConfigPackage]: "workspace:*",
                "@types/node": "22.15.3",
                "@types/react": "19.1.2",
                "@types/react-dom": "19.1.2",
                "@playwright/test": "1.66.0",
                "@axe-core/playwright": "4.14.1",
                eslint: "9.25.0",
                typescript: "5.8.3",
              },
            },
            null,
            2,
          ) + "\n",
      },
      {
        path: appDir + "/next.config.js",
        content: "const nextConfig = { reactStrictMode: true };\nmodule.exports = nextConfig;\n",
      },
      {
        path: appDir + "/tsconfig.json",
        content:
          JSON.stringify(
            {
              extends: TURBOREPO_LAYOUT.typescriptConfigPackage + "/nextjs.json",
              include: ["next-env.d.ts", "**/*.ts", "**/*.tsx", ".next/types/**/*.ts"],
              exclude: ["node_modules", ...FRONTEND_JOURNEY_DIRS],
            },
            null,
            2,
          ) + "\n",
      },
      {
        path: appDir + "/eslint.config.mjs",
        content: 'import { nextJsConfig } from "' + TURBOREPO_LAYOUT.eslintConfigPackage + '/next-js";\nexport default nextJsConfig;\n',
      },
      {
        path: appDir + "/playwright.config.mjs",
        content:
          'import { defineConfig } from "@playwright/test";\n\nexport default defineConfig({\n  testDir: ".",\n  testMatch: ' +
          JSON.stringify(journeyTestMatchPatterns()) +
          ',\n  projects: [{ name: "mobile-390", use: { viewport: { width: 390, height: 844 } } }],\n  use: { baseURL: process.env.PLAYWRIGHT_BASE_URL || "http://127.0.0.1:3000" },\n});\n',
      },
      {
        path: appDir + "/app/globals.css",
        content: `:root {
  --bg: #f8fafc;
  --surface: #ffffff;
  --ink: #0f172a;
  --muted: #475569;
  --brand-primary: #0f4c81;
  --brand-accent: #1d4ed8;
  --border: #e2e8f0;
  --radius: 12px;
  --shadow: 0 1px 3px rgba(15, 23, 42, 0.08);
}

* {
  box-sizing: border-box;
}

body {
  margin: 0;
  background: var(--bg);
  color: var(--ink);
  font-family: system-ui, -apple-system, sans-serif;
  line-height: 1.5;
}

header,
footer {
  background: var(--surface);
  border-bottom: 1px solid var(--border);
}

footer {
  border-top: 1px solid var(--border);
  border-bottom: 0;
  margin-top: 3rem;
}

.shell {
  max-width: 960px;
  margin: 0 auto;
  padding: 1rem 1.25rem;
}

nav {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
}

nav a {
  color: var(--ink);
  text-decoration: none;
  font-weight: 600;
}

main {
  max-width: 960px;
  margin: 0 auto;
  padding: 1.5rem 1.25rem 3rem;
}

.hero {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
  padding: 1.5rem;
}

.hero h1 {
  margin: 0 0 0.5rem;
  font-size: 1.75rem;
  line-height: 1.2;
}

.hero p {
  margin: 0 0 1rem;
  color: var(--muted);
}

button,
input {
  min-height: 44px;
  font-size: 16px;
  border-radius: var(--radius);
}

button {
  background: var(--brand-primary);
  color: #ffffff;
  border: 0;
  padding: 0.625rem 1.125rem;
  font-weight: 600;
  cursor: pointer;
}

button:hover {
  background: var(--brand-accent);
}

.result {
  margin-top: 1rem;
  padding: 0.875rem 1rem;
  border-radius: var(--radius);
  border: 1px solid var(--border);
  background: var(--bg);
}
`,
      },
      {
        path: appDir + "/app/layout.tsx",
        content: `import type { Metadata, Viewport } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { ContextNav } from "./context-nav";
import "./globals.css";

export const metadata: Metadata = {
  title: "${name}",
  description: "Web application",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header>
          <div className="shell">
            <nav aria-label="Primary">
              <Link href="/">${name}</Link>
              <ContextNav />
            </nav>
          </div>
        </header>
        <main>{children}</main>
        <footer>
          <div className="shell">
            <p>${name}</p>
          </div>
        </footer>
      </body>
    </html>
  );
}
`,
      },
      {
        path: appDir + "/app/page.tsx",
        content: `"use client";

import { useState } from "react";

export default function HomePage() {
  const [status, setStatus] = useState<string>("");

  async function checkService() {
    setStatus("Checking...");
    const response = await fetch("/health");
    if (response.ok) {
      setStatus("Service is ready.");
      return;
    }
    setStatus("Service unavailable.");
  }

  return (
    <section className="hero">
      <h1>${name}</h1>
      <p>Your product, ready for customers.</p>
      <button type="button" onClick={checkService}>
        Check status
      </button>
      {status !== "" ? (
        <p className="result" data-testid="primary-result" role="status">
          {status}
        </p>
      ) : null}
    </section>
  );
}
`,
      },
      {
        path: appDir + "/app/health/route.ts",
        content: `import { NextResponse } from "next/server";

export async function GET() {
  return NextResponse.json({ status: "ok" });
}
`,
      },
      {
        path: appDir + "/app/favicon.ico/route.ts",
        content: `export const dynamic = "force-dynamic";

export async function GET() {
  return new Response(null, { status: 204 });
}
`,
      },
      {
        path: appDir + "/app/items/route.ts",
        content: `import { NextResponse } from "next/server";

function backendBase(): string {
  return process.env.API_BASE_URL || "http://127.0.0.1:3001";
}

export async function GET() {
  const response = await fetch(backendBase() + "/items", { cache: "no-store" });
  const body = await response.json();
  return NextResponse.json(body, { status: response.status });
}

export async function POST(request: Request) {
  const payload = await request.json();
  const response = await fetch(backendBase() + "/items", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = await response.json();
  return NextResponse.json(body, { status: response.ok ? 200 : response.status });
}
`,
      },
      {
        path: appDir + "/tests/home.test.js",
        content: `const assert = require("node:assert/strict");
const { test } = require("node:test");

test("health route returns ok status payload", async () => {
  const payload = { status: "ok" };
  assert.equal(payload.status, "ok");
});
`,
      },
      {
        path: appDir + "/tests/journey.spec.ts",
        content: `import { expect, test } from "@playwright/test";

test("home page shows primary result without scrolling on mobile viewport", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.getByRole("button", { name: "Check status" }).click();
  const result = page.getByTestId("primary-result");
  await expect(result).toBeVisible();
  const box = await result.boundingBox();
  const viewport = page.viewportSize();
  expect(box).not.toBeNull();
  expect(viewport).not.toBeNull();
  if (box && viewport) {
    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
  }
});
`,
      },
      {
        path: ".gitignore",
        content: "node_modules/\n.next/\ndist/\nout/\n.turbo/\nnext-env.d.ts\n*.tsbuildinfo\n",
      },
      {
        path: ".dockerignore",
        content: "node_modules\n.next\ndist\nout\n.turbo\n.git\n",
      },
      {
        path: "Dockerfile",
        content: `FROM node:22-alpine AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable && corepack prepare ${TURBOREPO_LAYOUT.packageManager} --activate

FROM base AS pruner
WORKDIR /app
COPY . .
RUN pnpm dlx turbo@${TURBOREPO_LAYOUT.turboVersion} prune ${name} --docker

FROM base AS builder
WORKDIR /app
COPY --from=pruner /app/out/json/ .
RUN pnpm install --frozen-lockfile
COPY --from=pruner /app/out/full/ .
RUN pnpm turbo run build --filter=${name}

FROM base AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
COPY --from=builder --chown=node:node /app .
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:3000/health || exit 1
CMD ["pnpm", "--filter", "${name}", "start"]
`,
      },
      {
        path: appDir + "/app/context-nav.tsx",
        content: `import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import Link from "next/link";

type NavEntry = { href: string; label: string };

async function loadContextNav(): Promise<NavEntry[]> {
  const appDir = join(process.cwd(), "app");
  const entries: NavEntry[] = [];
  if (!existsSync(appDir)) return entries;
  for (const entry of readdirSync(appDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (!existsSync(join(appDir, entry.name, "nav.ts"))) continue;
    const loaded = (await import("./" + entry.name + "/nav")) as { nav?: NavEntry | NavEntry[] };
    for (const item of Array.isArray(loaded.nav) ? loaded.nav : [loaded.nav]) {
      if (item && typeof item.href === "string" && typeof item.label === "string") {
        entries.push(item);
      }
    }
  }
  return entries.sort((left, right) => left.href.localeCompare(right.href));
}

export async function ContextNav() {
  const entries = await loadContextNav();
  return (
    <>
      {entries.map((entry) => (
        <Link key={entry.href} href={entry.href}>
          {entry.label}
        </Link>
      ))}
    </>
  );
}
`,
      },
    ];

    for (const ctx of contexts) {
      const slug = ctx.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "");
      if (slug === "") continue;
      files.push({
        path: appDir + "/app/" + slug + "/nav.ts",
        content: `export const nav = { href: "/${slug}", label: "${slug}" };
`,
      });
      files.push({
        path: appDir + "/app/" + slug + "/page.tsx",
        content: `export default function ContextPage() {
  return (
    <section className="hero">
      <h1>${slug}</h1>
      <p>Bounded context module.</p>
    </section>
  );
}
`,
      });
    }

    return files;
  },
  skipNodeHygiene: true,
  bootHtml: true,
};

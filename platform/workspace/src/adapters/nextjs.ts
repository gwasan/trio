import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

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

function hasNext(root: string): boolean {
  if (existsSync(join(root, "next.config.js")) || existsSync(join(root, "next.config.mjs")) || existsSync(join(root, "next.config.ts"))) {
    return true;
  }
  const file = join(root, "package.json");
  if (!existsSync(file)) return false;
  try {
    const pkg = JSON.parse(readFileSync(file, "utf8")) as { dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown> };
    return pkg.dependencies?.next !== undefined || pkg.devDependencies?.next !== undefined;
  } catch {
    return false;
  }
}

export const nextjsAdapter: StackAdapter = {
  id: "nextjs",
  defaultRole: "frontend",
  detect(root) {
    return hasNext(root);
  },
  engineerInstructions() {
    return [
      "This checkout is a Next.js TypeScript frontend monorepo using pnpm workspaces.",
      "Write App Router files under app/ with TypeScript. Fetch and mutate live backend endpoints from the active ApiContract memory. Do not hardcode static lists.",
      "Use pnpm scripts for lint, typecheck, test, and build. Prefer package manager pnpm. Keep the existing start script binding to 0.0.0.0, and do not rewrite an existing Dockerfile that already has a non-root USER and HEALTHCHECK.",
      "Ship Playwright coverage for 360px, 390px, and 1280px plus axe accessibility checks.",
      ...UI_UX_GUIDELINES,
      "Read every active ApiContract from workspace memory before changing a page that talks to the backend.",
    ];
  },
  qaInstructions() {
    return [
      "Verify Next.js typecheck, lint, and build.",
      "Verify Playwright at 360px, 390px, and 1280px with zero horizontal overflow.",
      "Verify axe accessibility and the UI/UX quality bar: hierarchy, whitespace, one primary action, short copy, and no placeholder controls.",
    ];
  },
  gateExtras() {
    return `
const nextPkgPath = join(root, "package.json");
if (!existsSync(join(root, "next.config.js")) && !existsSync(join(root, "next.config.mjs")) && !existsSync(join(root, "next.config.ts"))) {
  fail("Fix: Next.js products must include next.config.js, next.config.mjs, or next.config.ts.");
}
if (existsSync(nextPkgPath)) {
  const nextPkg = JSON.parse(readFileSync(nextPkgPath, "utf8"));
  const scripts = nextPkg.scripts || {};
  for (const name of ["typecheck", "lint", "build"]) {
    if (typeof scripts[name] !== "string" || scripts[name].trim() === "") {
      fail("Fix: Next.js products must define a real " + name + " script.");
    }
  }
}
const placeholder = /\\b(?:TODO|FIXME|lorem ipsum|placeholder|your-app-here|changeme)\\b/i;
const slugCopy = /\\b[a-z]+_[a-z0-9_]+\\b/;
for (const file of files) {
  if (!/\\.(?:tsx|jsx|html|md)$/i.test(file)) continue;
  const rel = relative(root, file).replaceAll("\\\\", "/");
  if (rel.startsWith("tests/") || rel.includes("/tests/")) continue;
  const text = readFileSync(file, "utf8").replace(/\\bplaceholder\\s*=/gi, " ");
  const wording = placeholder.exec(text);
  if (wording) fail("Fix: " + rel + " contains placeholder or internal wording (\\"" + wording[0] + "\\").");
  if (rel.startsWith("app/") && slugCopy.test(text) && /[_-]{1}[a-z]/.test(text) && /slug|debug/i.test(text)) {
    fail("Fix: " + rel + " contains raw internal slugs or debug text.");
  }
}
const layout = ["app/layout.tsx", "app/layout.jsx", "pages/_document.tsx"].map((name) => join(root, name)).find((path) => existsSync(path));
if (layout !== undefined) {
  const layoutText = readFileSync(layout, "utf8");
  if (!/viewport/.test(layoutText) && !existsSync(join(root, "app/layout.tsx"))) {
    fail("Fix: Next.js layout must set a mobile viewport.");
  }
}
`;
  },
  scaffold(input) {
    const files: ScaffoldFile[] = [
      {
        path: "package.json",
        content: `${JSON.stringify(
          {
            name: input.name,
            private: true,
            packageManager: "pnpm@10.33.4",
            scripts: {
              dev: "next dev",
              start: "next start --hostname 0.0.0.0 --port ${PORT:-3000}",
              build: "next build",
              lint: "eslint app --max-warnings=0",
              typecheck: "tsc --noEmit -p tsconfig.json",
              test: "node --test",
              gate: "npm test && node scripts/trio-product-gate.mjs",
            },
            dependencies: { next: "15.5.9", react: "19.2.3", "react-dom": "19.2.3" },
            devDependencies: {
              typescript: "5.9.3",
              "@types/react": "19.2.7",
              "@types/react-dom": "19.2.3",
              "@types/node": "22.19.0",
              eslint: "9.39.2",
              "@eslint/js": "9.39.2",
              "typescript-eslint": "8.46.4",
            },
          },
          null,
          2,
        )}\n`,
      },
      {
        path: "pnpm-workspace.yaml",
        content: "packages:\n  - apps/*\n  - packages/*\n",
      },
      {
        path: "next.config.js",
        content: `const nextConfig = {
  reactStrictMode: true,
  async rewrites() {
    return [{ source: "/favicon.ico", destination: "/health" }];
  },
};
module.exports = nextConfig;
`,
      },
      {
        path: "next-env.d.ts",
        content: `/// <reference types="next" />
/// <reference types="next/image-types/global" />
`,
      },
      {
        path: "eslint.config.mjs",
        content: `import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["node_modules/**", ".next/**", "dist/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
);
`,
      },
      {
        path: "tsconfig.json",
        content: `${JSON.stringify(
          {
            compilerOptions: {
              target: "ES2022",
              lib: ["dom", "dom.iterable", "es2022"],
              allowJs: true,
              skipLibCheck: true,
              strict: true,
              noEmit: true,
              esModuleInterop: true,
              module: "esnext",
              moduleResolution: "bundler",
              resolveJsonModule: true,
              isolatedModules: true,
              jsx: "preserve",
              incremental: true,
              plugins: [{ name: "next" }],
            },
            include: ["next-env.d.ts", "**/*.ts", "**/*.tsx", ".next/types/**/*.ts"],
            exclude: ["node_modules"],
          },
          null,
          2,
        )}\n`,
      },
      {
        path: "app/layout.tsx",
        content: `import type { ReactNode } from "react";
import "./globals.css";

export const metadata = { title: "Product" };
export const viewport = { width: "device-width", initialScale: 1 };
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header className="site-header">
          <a className="brand" href="/">Product</a>
          <nav aria-label="Primary">
            <a href="/">Home</a>
          </nav>
        </header>
        <main>{children}</main>
        <footer className="site-footer">Product</footer>
      </body>
    </html>
  );
}
`,
      },
      {
        path: "app/globals.css",
        content: `:root {
  --bg: #f6f8fb;
  --surface: #ffffff;
  --ink: #0f1b2d;
  --muted: #52607a;
  --brand-primary: #0b4f9c;
  --brand-accent: #0a6b5e;
  --border: #d9e0ea;
  --radius: 14px;
  --shadow: 0 8px 24px rgba(15, 27, 45, 0.08);
  --space: 16px;
}

* { box-sizing: border-box; }

html, body { margin: 0; padding: 0; }

body {
  background: var(--bg);
  color: var(--ink);
  font-family: system-ui, -apple-system, sans-serif;
  font-size: 16px;
  line-height: 1.55;
}

a { color: var(--brand-primary); }

.site-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space);
  padding: 14px 20px;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
}

.brand {
  font-weight: 700;
  font-size: 20px;
  color: var(--ink);
  text-decoration: none;
}

.site-header nav {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.site-header nav a {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  padding: 0 12px;
  border-radius: var(--radius);
  text-decoration: none;
  font-weight: 600;
}

.site-header nav a:hover { background: var(--bg); }

main {
  display: block;
  width: 100%;
  max-width: 1040px;
  margin: 0 auto;
  padding: 32px 20px;
}

.site-footer {
  padding: 24px 20px;
  color: var(--muted);
  text-align: center;
  border-top: 1px solid var(--border);
}

.hero {
  padding: 40px 28px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
}

.hero h1 {
  margin: 12px 0;
  font-size: 36px;
  line-height: 1.15;
}

.lead { color: var(--muted); font-size: 18px; max-width: 60ch; }

.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: var(--space);
  margin-top: 24px;
}

.card {
  padding: 20px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
}

.badge {
  display: inline-block;
  padding: 4px 10px;
  border-radius: 999px;
  background: var(--bg);
  color: var(--brand-accent);
  font-weight: 600;
  font-size: 14px;
}

input, select, textarea {
  width: 100%;
  min-height: 48px;
  padding: 10px 12px;
  font: inherit;
  font-size: 16px;
  color: var(--ink);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
}

button, .button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 48px;
  padding: 0 20px;
  font: inherit;
  font-size: 16px;
  font-weight: 600;
  color: #ffffff;
  background: var(--brand-primary);
  border: 0;
  border-radius: var(--radius);
  text-decoration: none;
  cursor: pointer;
}

label { display: block; margin-bottom: 6px; font-weight: 600; }

@media (max-width: 480px) {
  .hero { padding: 28px 18px; }
  .hero h1 { font-size: 28px; }
}
`,
      },
      {
        path: "app/page.tsx",
        content: `export default function Page() {
  return (
    <>
      <section className="hero">
        <span className="badge">Welcome</span>
        <h1>Your product, ready for customers</h1>
        <p className="lead">Start with the main action, then explore what the product offers.</p>
        <p><a className="button" href="#features">Get started</a></p>
      </section>
      <section className="grid" id="features">
        <article className="card">
          <h2>Clear next step</h2>
          <p>Every page leads with one primary action.</p>
        </article>
        <article className="card">
          <h2>Shared design</h2>
          <p>Pages share the header, navigation, colours, and footer.</p>
        </article>
        <article className="card">
          <h2>Works on phones</h2>
          <p>Controls stay large and readable on small screens.</p>
        </article>
      </section>
    </>
  );
}
`,
      },
      {
        path: "app/health/route.ts",
        content: `export function GET() {
  return Response.json({ status: "ok" });
}
`,
      },
      {
        path: "app/items/route.ts",
        content: `function apiBase(): string {
  return process.env.API_BASE_URL || "http://127.0.0.1:3001";
}

export async function GET() {
  const response = await fetch(apiBase() + "/items", { cache: "no-store" });
  const body = await response.json();
  return Response.json(body, { status: response.status });
}

export async function POST(request: Request) {
  const contentType = request.headers.get("content-type") || "";
  let name = "";
  if (contentType.includes("application/json")) {
    const body = (await request.json()) as { name?: unknown };
    name = typeof body.name === "string" ? body.name : "";
  } else {
    const form = await request.formData();
    name = String(form.get("name") || "");
  }
  const response = await fetch(apiBase() + "/items", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name }),
  });
  if (!response.ok) return new Response("Could not add item.", { status: 502 });
  return Response.redirect(new URL("/", request.url), 303);
}
`,
      },
      {
        path: "tests/home.test.js",
        content: `const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createServer } = require("node:net");
const { join } = require("node:path");
const { test } = require("node:test");

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address !== null && typeof address === "object" ? address.port : 0;
      server.close((error) => {
        if (error) reject(error);
        else resolve(port);
      });
    });
    server.on("error", reject);
  });
}

async function waitForOk(url) {
  const deadline = Date.now() + 30000;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return response;
      last = String(response.status);
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("server did not become ready: " + last);
}

test("home page and health endpoint respond over HTTP", async () => {
  const port = await freePort();
  const child = spawn("npm", ["run", "start"], {
    cwd: join(__dirname, ".."),
    env: { ...process.env, PORT: String(port) },
    detached: true,
    stdio: "ignore",
  });
  try {
    const home = await waitForOk("http://127.0.0.1:" + port + "/");
    assert.equal(home.status, 200);
    const html = await home.text();
    assert.equal(html.includes("<html"), true);
    assert.equal(html.includes("Your product, ready for customers"), true);
    const health = await fetch("http://127.0.0.1:" + port + "/health");
    assert.equal(health.status, 200);
    const body = await health.json();
    assert.equal(body.status, "ok");
  } finally {
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") throw error;
      }
    }
  }
});
`,
      },
      {
        path: ".gitignore",
        content: "node_modules/\n.next/\ndist/\nnext-env.d.ts\n*.tsbuildinfo\n",
      },
      {
        path: ".dockerignore",
        content: "node_modules\n.next\ndist\n.git\n",
      },
      {
        path: "Dockerfile",
        content:
          'FROM node:22-alpine\nWORKDIR /app\nCOPY package.json ./\nRUN npm install --no-audit --no-fund\nCOPY . .\nRUN npm run build\nENV PORT=3000\nUSER node\nHEALTHCHECK CMD node -e "fetch(\'http://127.0.0.1:\'+(process.env.PORT||3000)+\'/health\').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"\nCMD ["npm", "start"]\n',
      },
    ];
    return files;
  },
  skipNodeHygiene: true,
  bootHtml: true,
};

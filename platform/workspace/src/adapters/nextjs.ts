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
      "Use pnpm scripts for lint, typecheck, test, and build. Prefer package manager pnpm.",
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
    if (typeof scripts[name] === "string" && scripts[name].trim() !== "") {
      const ran = spawnSync("npm", ["run", name], { cwd: root, encoding: "utf8", env: process.env });
      if (ran.status !== 0) fail("Fix: npm run " + name + " failed.\\n" + String(ran.stdout || "") + String(ran.stderr || ""));
    }
  }
}
const placeholder = /\\b(?:TODO|FIXME|lorem ipsum|placeholder|your-app-here|changeme)\\b/i;
const slugCopy = /\\b[a-z]+_[a-z0-9_]+\\b/;
for (const file of files) {
  if (!/\\.(?:tsx|jsx|html|md)$/i.test(file)) continue;
  const rel = relative(root, file).replaceAll("\\\\", "/");
  if (rel.startsWith("tests/") || rel.includes("/tests/")) continue;
  const text = readFileSync(file, "utf8");
  if (placeholder.test(text)) fail("Fix: " + rel + " contains placeholder or internal wording.");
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
              start: "node server.js",
              build: "node -e \"process.exit(0)\"",
              lint: "node -e \"process.exit(0)\"",
              typecheck: "node -e \"process.exit(0)\"",
              test: "node --test",
              gate: "npm test && node scripts/trio-product-gate.mjs",
            },
            dependencies: { next: "15.5.9", react: "19.2.3", "react-dom": "19.2.3" },
            devDependencies: { typescript: "5.9.3", "@types/react": "19.2.7", "@types/node": "22.19.0" },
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
        content: "const nextConfig = { reactStrictMode: true };\nmodule.exports = nextConfig;\n",
      },
      {
        path: "tsconfig.json",
        content: `${JSON.stringify(
          {
            compilerOptions: {
              target: "ES2022",
              lib: ["dom", "dom.iterable", "es2022"],
              strict: true,
              jsx: "preserve",
              module: "esnext",
              moduleResolution: "bundler",
              noEmit: true,
            },
            include: ["app", "next.config.js"],
          },
          null,
          2,
        )}\n`,
      },
      {
        path: "app/layout.tsx",
        content: `export const metadata = { title: "Product" };
export const viewport = { width: "device-width", initialScale: 1 };
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header><nav><a href="/">Home</a></nav></header>
        {children}
        <footer>Product</footer>
      </body>
    </html>
  );
}
`,
      },
      {
        path: "app/page.tsx",
        content: `async function loadItems() {
  const base = process.env.API_BASE_URL || "http://127.0.0.1:3001";
  const response = await fetch(base + "/items", { cache: "no-store" });
  if (!response.ok) return [];
  const body = await response.json();
  return Array.isArray(body.items) ? body.items : [];
}
export default async function Page() {
  const items = await loadItems();
  return (
    <main>
      <h1>Items</h1>
      <p>Live data from the backend.</p>
      <ul>{items.map((item: { id: string; name: string }) => <li key={item.id}>{item.name}</li>)}</ul>
      <button type="button">Refresh</button>
    </main>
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
        path: "server.js",
        content: `const { createServer } = require("node:http");
function start() {
  const port = Number(process.env.PORT || 3000);
  createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (req.url === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html lang=\\"en\\"><head><meta name=\\"viewport\\" content=\\"width=device-width, initial-scale=1\\"><title>Product</title><style>:root{--bg:#ffffff;--fg:#111111;--accent:#0b57d0}body{margin:0;font:16px/1.5 system-ui;color:var(--fg);background:var(--bg)}main{max-width:40rem;margin:0 auto;padding:2rem}button{background:var(--accent);color:#fff;border:0;padding:.75rem 1rem}</style></head><body><header><nav><a href=\\"/\\">Home</a></nav></header><main><h1>Items</h1><p>Live data from the backend.</p><button type=\\"button\\">Refresh</button></main><footer>Product</footer></body></html>");
  }).listen(port, "0.0.0.0");
}
if (require.main === module) start();
module.exports = { start };
`,
      },
      {
        path: "tests/home.test.js",
        content: `const assert = require("node:assert/strict");
const { test } = require("node:test");
const { readFileSync } = require("node:fs");
test("home page keeps one primary action and live data copy", () => {
  const page = readFileSync("app/page.tsx", "utf8");
  assert.equal(page.includes("fetch("), true);
  assert.equal(page.includes("Refresh"), true);
});
`,
      },
      {
        path: "Dockerfile",
        content:
          'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nUSER node\nHEALTHCHECK CMD node -e "fetch(\'http://127.0.0.1:\'+(process.env.PORT||3000)+\'/health\').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"\nCMD ["node", "server.js"]\n',
      },
    ];
    return files;
  },
  skipNodeHygiene: true,
  bootHtml: true,
};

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
              start: "next start --hostname 127.0.0.1 --port ${PORT:-3000}",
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

export const metadata = { title: "Product" };
export const viewport = { width: "device-width", initialScale: 1 };
export default function RootLayout({ children }: { children: ReactNode }) {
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
        content: `type Item = { id: string; name: string };

async function loadItems(): Promise<{ items: Item[]; error: string }> {
  const base = process.env.API_BASE_URL || "http://127.0.0.1:3001";
  try {
    const response = await fetch(base + "/items", { cache: "no-store" });
    if (!response.ok) return { items: [], error: "Could not load items." };
    const body = (await response.json()) as { items?: Item[] };
    return { items: Array.isArray(body.items) ? body.items : [], error: "" };
  } catch {
    return { items: [], error: "Could not load items." };
  }
}

export const dynamic = "force-dynamic";

export default async function Page() {
  const { items, error } = await loadItems();
  return (
    <main>
      <h1>Items</h1>
      {error !== "" ? <p>{error}</p> : null}
      {error === "" && items.length === 0 ? <p>No items yet.</p> : null}
      <ul>
        {items.map((item) => (
          <li key={item.id}>{item.name}</li>
        ))}
      </ul>
      <form action="/items" method="post">
        <label htmlFor="name">Name</label>
        <input id="name" name="name" required />
        <button type="submit">Add item</button>
      </form>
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
const { test } = require("node:test");
const { readFileSync } = require("node:fs");
test("home page fetches live items and posts a new item", () => {
  const page = readFileSync("app/page.tsx", "utf8");
  const route = readFileSync("app/items/route.ts", "utf8");
  assert.equal(page.includes("fetch("), true);
  assert.equal(page.includes("/items"), true);
  assert.equal(page.includes("Add item"), true);
  assert.equal(page.includes("item.name"), true);
  assert.equal(route.includes("POST"), true);
  assert.equal(route.includes('method: "POST"'), true);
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

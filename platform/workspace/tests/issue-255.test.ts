import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { openTeamStore } from "../../team-store/src/index.ts";
import { nextjsAdapter } from "../src/adapters/nextjs.ts";
import { deployCard } from "../src/cards.ts";
import { handleSelect } from "../src/engine.ts";
import { generateProduct, repairHints } from "../src/generate.ts";
import { productGateScript } from "../src/product-gate.ts";
import { indexRepository } from "../src/repo-index.ts";
import "./fixture-browser-checkers.ts";

function writeFile(root: string, relativePath: string, content: string): void {
  const path = join(root, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function scaffoldFile(path: string): string {
  const file = nextjsAdapter.scaffold({ name: "web", role: "frontend" }).find((item) => item.path === path);
  assert.ok(file, path + " missing from the Next.js scaffold");
  return file.content;
}

test("Next.js scaffold ships a design system, shared shell, and neutral landing page", () => {
  const css = scaffoldFile("apps/web/app/globals.css");
  for (const token of ["--bg", "--surface", "--ink", "--muted", "--brand-primary", "--brand-accent", "--border", "--radius", "--shadow"]) {
    assert.equal(css.includes(token + ":"), true, token);
  }
  assert.match(css, /font-family:\s*system-ui, -apple-system, sans-serif/);
  assert.match(css, /min-height:\s*4[48]px/);
  assert.match(css, /font-size:\s*16px/);
  const layout = scaffoldFile("apps/web/app/layout.tsx");
  assert.equal(layout.includes('import "./globals.css"'), true);
  assert.equal(layout.includes("<nav"), true);
  assert.equal(layout.includes("<main>"), true);
  assert.equal(layout.includes("<footer"), true);
  const page = scaffoldFile("apps/web/app/page.tsx");
  assert.equal(page.includes("Add item"), false);
  assert.equal(page.includes("<h1>Items</h1>"), false);
  assert.equal(page.includes('className="hero"'), true);
  const homeTest = scaffoldFile("apps/web/tests/home.test.js");
  assert.equal(homeTest.includes('includes("Add item"), true'), false);
});

test("repository index surfaces CSS custom properties and tsx design tokens", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-050-index-"));
  try {
    writeFile(root, "app/globals.css", ":root { --brand-primary: #0b4f9c; --radius: 14px; }\n");
    writeFile(root, "app/layout.tsx", "export const brand = \"var(--brand-accent)\";\n");
    const index = indexRepository(root);
    assert.equal(index.tokens.includes("--brand-primary"), true, index.tokens.join(","));
    assert.equal(index.tokens.includes("--radius"), true);
    assert.equal(index.tokens.includes("--brand-accent"), true);
    assert.equal(index.components.includes("app/layout.tsx"), true);
    assert.equal(index.components.includes("app/globals.css"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Next.js builder guidance allows shared shell edits and requires design tokens and mobile sizing", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-050-prompt-"));
  try {
    writeFile(checkout, "package.json", JSON.stringify({ name: "web", private: true, dependencies: { next: "15.5.9" }, scripts: { test: "node --test" } }) + "\n");
    writeFile(checkout, "app/page.tsx", "export default function Page() { return null; }\n");
    const prompts: string[] = [];
    const provider: ModelProvider = {
      id: "openai-compatible",
      modelId: "stub-engineer",
      async complete(request) {
        prompts.push(request.message);
        return "not a manifest";
      },
    };
    await generateProduct({ checkout, team: "team-a", title: "Build the lookup page", provider, stack: "nextjs" });
    const prompt = prompts.join("\n");
    assert.equal(prompt.includes("preserve package.json, next.config.*, app/layout.tsx, app/page.tsx"), false);
    assert.match(prompt, /shared <nav> in app\/layout\.tsx/);
    assert.match(prompt, /semantic CSS variables in app\/globals\.css/);
    assert.match(prompt, /human-readable cards/);
    assert.match(prompt, /at least 44px tall/);
    assert.match(prompt, /NEVER run npm run build inside individual test files/);
    assert.match(prompt, /NEVER hard-code a port such as 3002/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("repair hints stop builds inside tests and hard-coded port 3002", () => {
  const build = repairHints("not ok 2 - alerts API and page\n  Error: Command failed: npm run build").join("\n");
  assert.match(build, /do not run npm run build inside test files/);
  const port = repairHints("Error: listen EADDRINUSE: address already in use 127.0.0.1:3002").join("\n");
  assert.match(port, /never hard-code port 3002/);
});

function gateFixture(prefix: string, styled: boolean): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  writeFile(root, "package.json", JSON.stringify({ name: "web", private: true, dependencies: { next: "15.5.9" }, scripts: { test: "node --test" } }) + "\n");
  writeFile(root, "next.config.js", "module.exports = {};\n");
  writeFile(
    root,
    "Dockerfile",
    'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nUSER node\nHEALTHCHECK CMD true\nCMD ["npm", "start"]\n',
  );
  const layout = styled
    ? 'import "./globals.css";\nexport default function RootLayout({ children }) { return <html lang="en"><body><nav><a href="/">Home</a></nav>{children}</body></html>; }\n'
    : 'export default function RootLayout({ children }) { return <html lang="en"><body><header><nav><a href="/">Home</a></nav></header>{children}</body></html>; }\n';
  writeFile(root, "app/layout.tsx", layout);
  if (styled) writeFile(root, "app/globals.css", ":root { --brand-primary: #0b4f9c; }\nbody { font-family: system-ui, -apple-system, sans-serif; }\n");
  writeFile(
    root,
    "app/page.tsx",
    styled
      ? 'export default function Page() { return <section className="hero"><h1>Welcome</h1></section>; }\n'
      : 'export default function Page() { return <main><h1>Items</h1><form><button type="submit">Add item</button></form></main>; }\n',
  );
  writeFile(root, "app/lookup/page.tsx", "export default function Lookup() { return <main><h1>Lookup</h1></main>; }\n");
  mkdirSync(join(root, "scripts"), { recursive: true });
  writeFileSync(join(root, "scripts/trio-product-gate.mjs"), productGateScript("nextjs"));
  return root;
}

function runGate(root: string): string {
  const ran = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], {
    cwd: root,
    encoding: "utf8",
    timeout: 110_000,
    env: { ...process.env, CI: "", NODE_PATH: join(process.cwd(), "node_modules") },
  });
  return String(ran.stdout ?? "") + String(ran.stderr ?? "");
}

test("product gate flags missing stylesheet, missing nav links, and the untouched Items starter", () => {
  const root = gateFixture("trio-050-gate-bad-", false);
  try {
    const out = runGate(root);
    assert.match(out, /no stylesheet is loaded/);
    assert.doesNotMatch(out, /shared <nav> does not link to these pages/);
    assert.match(out, /untouched Items starter/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("product gate accepts a styled shell whose nav links every static page", () => {
  const root = gateFixture("trio-050-gate-good-", true);
  writeFile(root, "app/layout.tsx", 'import "./globals.css";\nexport default function RootLayout({ children }) { return <html lang="en"><body><nav><a href="/">Home</a><a href="/lookup">Lookup</a></nav>{children}</body></html>; }\n');
  try {
    const out = runGate(root);
    assert.doesNotMatch(out, /no stylesheet is loaded/);
    assert.doesNotMatch(out, /shared <nav> does not link/);
    assert.doesNotMatch(out, /untouched Items starter/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("product gate checks every route for Times New Roman and short mobile controls", () => {
  const script = productGateScript("nextjs");
  assert.match(script, /times new roman/i);
  assert.match(script, /shorter than 44px at 390px/);
  assert.match(script, /trioPageRoutes/);
});

test("merge without a deploy URL reports Merged to main, and with one reports live", async () => {
  for (const deployed of [false, true]) {
    const dataDir = mkdtempSync(join(tmpdir(), "trio-050-merge-"));
    const store = openTeamStore({ team: "team-a", dataDir });
    const saved = { ...process.env };
    const originalFetch = globalThis.fetch;
    try {
      process.env.TRIO_DELIVERY_MODE = "local";
      globalThis.fetch = (async () => {
        throw new Error("local merge must not call GitHub");
      }) as typeof fetch;
      const taskId = "task-merge-050";
      store.upsertTask({
        id: taskId,
        title: "Add lookup",
        status: "qa-passed",
        issueUrl: "https://github.com/example/shop/issues/7",
        pullUrl: "local://example/shop/pull/abc",
        qaVerdict: "pass",
        qaEvidence: "[]",
      });
      const card = deployCard("deploy-merge-050", taskId);
      store.appendMessage({
        bot: "chief-of-staff",
        role: "assistant",
        text: "Quality Assurance passed.",
        blocks: [{ kind: "option-card", payload: card }],
      });
      const commit = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
      const teamDir = join(dataDir, "teams", "team-a");
      const proofDir = join(teamDir, "proof", commit);
      mkdirSync(proofDir, { recursive: true });
      const criterion = "The lookup page shows the result";
      writeFileSync(join(proofDir, "journey.webm"), Buffer.from([0x1a, 0x45, 0xdf, 0xa3, ...Buffer.alloc(120, 2)]));
      writeFileSync(join(proofDir, "ac1-desktop.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Buffer.alloc(120, 1)]));
      writeFileSync(join(proofDir, "ac1-390.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Buffer.alloc(120, 1)]));
      writeFileSync(join(proofDir, "ac1-trace.zip"), Buffer.from([0x50, 0x4b, 0x03, 0x04, ...Buffer.alloc(120, 3)]));
      writeFileSync(join(proofDir, "manifest.json"), JSON.stringify({
        commit,
        commits: {},
        criteria: [criterion],
        recording: "journey.webm",
        shots: [{ criterion, journey: "tests/lookup.spec.ts", passed: true, desktop: "ac1-desktop.png", mobile: "ac1-390.png", trace: "ac1-trace.zip" }],
        files: {},
      }));
      writeFileSync(join(teamDir, "proof", "task-" + taskId + ".json"), JSON.stringify({ commit, criteria: [criterion] }));
      const repo = deployed
        ? { name: "shop", repo: "example/shop", defaultBranch: "main", deployUrl: "https://shop.example.com" }
        : { name: "shop", repo: "example/shop", defaultBranch: "main" };
      await handleSelect({ team: "team-a", store, dataDir, targetRepos: [repo] }, "chief-of-staff", {
        cardId: card.id,
        optionIds: ["merge-deploy"],
      });
      const text = store.listMessages("chief-of-staff").filter((message) => message.role === "assistant").at(-1)?.text ?? "";
      assert.equal(text, deployed ? "The change is live." : "Merged to main.");
    } finally {
      globalThis.fetch = originalFetch;
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      for (const [key, value] of Object.entries(saved)) if (value !== undefined) process.env[key] = value;
      store.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  }
});

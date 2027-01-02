import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { openWorkspaceMemory } from "../../team-store/src/workspace-memory.ts";
import { generateProduct, repairHints, scaffoldManifestProblems } from "../src/generate.ts";
import { refreshRepoMemory } from "../src/memory-refresh.ts";
import "./fixture-browser-checkers.ts";

function writeCheckoutFile(root: string, relativePath: string, content: string): void {
  const path = join(root, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function nextPackage(): string {
  return `${JSON.stringify(
    {
      name: "storefront",
      scripts: { build: "next build", start: "next start", test: "node --test" },
      dependencies: { next: "15.5.9", react: "19.2.3", "react-dom": "19.2.3" },
    },
    null,
    2,
  )}\n`;
}

function delimited(files: readonly { path: string; content: string }[], summary = "Ship a storefront change."): string {
  return [
    `SUMMARY: ${summary}`,
    "TEST_COMMAND: npm test",
    "DOCKERFILE_PATH: Dockerfile",
    "",
    ...files.flatMap((file) => [`<<<FILE: ${file.path}>>>`, file.content.replace(/\n$/, ""), "<<<END_FILE>>>"]),
  ].join("\n");
}

test("scaffold validation rejects Next.js page and route files in the same App Router directory", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-226-collision-"));
  try {
    writeCheckoutFile(checkout, "package.json", nextPackage());
    writeCheckoutFile(checkout, "app/page.tsx", "export default function Page() { return <main>Home</main>; }\n");
    writeCheckoutFile(checkout, "app/search/page.tsx", "export default function Page() { return <main>Search</main>; }\n");
    const emitted = scaffoldManifestProblems(checkout, [
      { path: "app/search/route.ts", content: "export function GET() { return Response.json({ ok: true }); }\n" },
    ]);
    assert.equal(emitted.some((problem) => /app\/search\/page\.tsx/.test(problem) && /app\/search\/route\.ts/.test(problem)), true);
    assert.equal(emitted.some((problem) => /app\/search\/page\.tsx/.test(problem) && /app\/api\/search\/route\.ts/.test(problem)), true);
    assert.equal(emitted.some((problem) => /never emit app\/<dir>\/route\.ts beside page\.tsx/i.test(problem)), true);

    const srcApp = scaffoldManifestProblems(checkout, [
      { path: "src/app/catalog/page.tsx", content: "export default function Page() { return <main>Catalog</main>; }\n" },
      { path: "src/app/catalog/route.js", content: "export function GET() { return Response.json({ ok: true }); }\n" },
    ]);
    assert.equal(srcApp.some((problem) => /src\/app\/catalog\/page\.tsx/.test(problem) && /src\/app\/catalog\/route\.js/.test(problem)), true);

    const allowed = scaffoldManifestProblems(checkout, [
      { path: "app/search/page.tsx", content: "export default function Page() { return <main>Search</main>; }\n" },
      { path: "app/api/search/route.ts", content: "export function GET() { return Response.json({ ok: true }); }\n" },
      { path: "app/health/route.ts", content: "export function GET() { return Response.json({ status: 'ok' }); }\n" },
    ]);
    assert.deepEqual(allowed, []);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("generateProduct restores the checkout when a Next.js page and route collide", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-226-restore-"));
  const originalPage = "export default function Page() { return <main>Search</main>; }\n";
  try {
    writeCheckoutFile(checkout, "package.json", nextPackage());
    writeCheckoutFile(checkout, "app/search/page.tsx", originalPage);
    const result = await generateProduct({
      checkout,
      team: "web",
      title: "Add a search page",
      stack: "nextjs",
      provider: {
        id: "openai-compatible",
        modelId: "stub-engineer",
        async complete() {
          return delimited([
            { path: "app/search/page.tsx", content: originalPage },
            { path: "app/search/route.ts", content: "export function GET() { return Response.json({ q: true }); }\n" },
          ]);
        },
      },
    });
    assert.equal(result.ok, false);
    assert.match(result.detail, /app\/search\/page\.tsx/);
    assert.match(result.detail, /app\/api\/search\/route\.ts/);
    assert.equal(readFileSync(join(checkout, "app/search/page.tsx"), "utf8"), originalPage);
    assert.equal(existsSync(join(checkout, "app/search/route.ts")), false);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("repairHints tell the Engineer to remove a colliding route after the Next.js parallel pages error", () => {
  const hints = repairHints(
    'Error: You cannot have two parallel pages that resolve to the same path. Please check /search/page and /search/route.',
  );
  assert.equal(
    hints.some(
      (hint) =>
        /remove the colliding route\.\*/i.test(hint) &&
        /app\/api\/\.\.\.\/route\.ts/.test(hint) &&
        /app\/<dir>\/page\.tsx/.test(hint),
    ),
    true,
  );
  assert.equal(hints.every((hint) => !hint.includes("\n")), true);
  assert.deepEqual(repairHints("ordinary assertion failed"), []);
});

test("refreshRepoMemory archives orphaned Repository nodes that are not configured workspace repositories", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-226-mem-"));
  const memory = openWorkspaceMemory({ dataDir });
  try {
    memory.writeFact({
      nodeKey: "repo:stale-service",
      type: "Repository",
      title: "stale-service",
      content: "example/stale-service@main",
      team: "web",
      sourceRef: "example/stale-service",
    });
    memory.writeFact({
      nodeKey: "repo:api",
      type: "Repository",
      title: "api",
      content: "example/api@main",
      team: "web",
      sourceRef: "example/api",
    });
    memory.writeFact({
      nodeKey: "charter:product-name",
      type: "ProductCharter",
      title: "Product name",
      content: "Storefront",
      team: "web",
      sourceRef: "chat:seed",
    });
    memory.writeFact({
      nodeKey: "glossary:sku",
      type: "GlossaryTerm",
      title: "SKU",
      content: "Stock keeping unit",
      team: "web",
      sourceRef: "chat:seed",
    });
    memory.writeFact({
      nodeKey: "rule:returns",
      type: "DomainRule",
      title: "Returns",
      content: "Returns close after 30 days",
      team: "web",
      sourceRef: "chat:seed",
    });
    refreshRepoMemory(memory, {
      team: "web",
      targetRepos: [{ name: "web", repo: "example/web", defaultBranch: "main" }],
      configuredRepos: [
        { name: "api", repo: "example/api", defaultBranch: "main" },
        { name: "web", repo: "example/web", defaultBranch: "main" },
      ],
    });
    const active = memory.listNodes({ status: "active", pageSize: 100 }).items;
    assert.equal(active.some((node) => node.nodeKey === "repo:stale-service"), false);
    assert.equal(active.some((node) => node.nodeKey === "repo:web"), true);
    assert.equal(active.some((node) => node.nodeKey === "repo:api"), true);
    assert.equal(active.some((node) => node.nodeKey === "charter:product-name"), true);
    assert.equal(active.some((node) => node.nodeKey === "glossary:sku"), true);
    assert.equal(active.some((node) => node.nodeKey === "rule:returns"), true);
    const archived = memory.listNodes({ status: "archived", pageSize: 50 }).items;
    assert.equal(archived.some((node) => node.nodeKey === "repo:stale-service"), true);
    const facts = memory.activeContext({ team: "web", query: "stale-service", limit: 12 });
    assert.equal(facts.some((node) => node.title === "stale-service"), false);
  } finally {
    memory.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("refreshRepoMemory archives orphaned package Repository nodes and keeps configured package nodes", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-226-pkg-"));
  const checkout = mkdtempSync(join(tmpdir(), "trio-226-pkg-root-"));
  const memory = openWorkspaceMemory({ dataDir });
  try {
    writeCheckoutFile(checkout, "package.json", `${JSON.stringify({ name: "demo-storefront" })}\n`);
    writeCheckoutFile(checkout, "services/api/package.json", `${JSON.stringify({ name: "api" })}\n`);
    writeCheckoutFile(checkout, "services/web/package.json", `${JSON.stringify({ name: "web" })}\n`);
    for (const name of ["stale-service", "api", "web", "storefront"]) {
      memory.writeFact({
        nodeKey: `package:${name}`,
        type: "Repository",
        title: name,
        content: `Package ${name}`,
        team: "web",
        sourceRef: `package:${name}`,
      });
    }
    memory.writeFact({
      nodeKey: "charter:product-name",
      type: "ProductCharter",
      title: "Product name",
      content: "Storefront",
      team: "web",
      sourceRef: "chat:seed",
    });
    refreshRepoMemory(memory, {
      team: "web",
      targetRepos: [{ name: "web", repo: "example/demo-storefront-web", defaultBranch: "main" }],
      configuredRepos: [
        { name: "api", repo: "example/demo-storefront-api", defaultBranch: "main" },
        { name: "web", repo: "example/demo-storefront-web", defaultBranch: "main" },
      ],
      targetRoots: [checkout],
    });
    const active = memory.listNodes({ status: "active", pageSize: 100 }).items;
    assert.equal(active.some((node) => node.nodeKey === "package:stale-service"), false);
    assert.equal(active.some((node) => node.nodeKey === "package:api"), true);
    assert.equal(active.some((node) => node.nodeKey === "package:web"), true);
    assert.equal(active.some((node) => node.nodeKey === "package:storefront"), true);
    assert.equal(active.some((node) => node.nodeKey === "charter:product-name"), true);
    const archived = memory.listNodes({ status: "archived", pageSize: 50 }).items;
    assert.equal(archived.some((node) => node.nodeKey === "package:stale-service"), true);
  } finally {
    memory.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(checkout, { recursive: true, force: true });
  }
});

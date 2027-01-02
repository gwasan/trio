import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { nestjsAdapter } from "../src/adapters/nestjs.ts";
import { nextjsAdapter } from "../src/adapters/nextjs.ts";
import { readCharterSnapshot } from "../src/charter.ts";
import { generateProductRepo } from "../src/generate-products.ts";
import { prepareSiblingContracts, siblingContractProblems } from "../src/sibling-contracts.ts";
import { TURBOREPO_LAYOUT, turborepoLayoutProblems } from "../src/turborepo-layout.ts";
import "./fixture-browser-checkers.ts";

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=seed", "-c", "user.email=seed@localhost", ...args], { cwd, encoding: "utf8" }).trim();

const write = (root: string, rel: string, text: string): void => {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

test("#281 starters and gate derive from the same pinned create-turbo manifest and write layout rules to .trio/charter.json", () => {
  assert.equal(TURBOREPO_LAYOUT.sourcePackage, "create-turbo");
  assert.match(TURBOREPO_LAYOUT.sourceVersion, /^\d+\.\d+\.\d+$/);

  const root = mkdtempSync(join(tmpdir(), "trio-281-manifest-"));
  try {
    const web = join(root, "web");
    const api = join(root, "api");
    generateProductRepo(root, { name: "web", repo: "example/web", defaultBranch: "main", role: "frontend", stack: "nextjs", path: "web" });
    generateProductRepo(root, { name: "api", repo: "example/api", defaultBranch: "main", role: "backend", stack: "nestjs", path: "api" });

    assert.deepEqual(turborepoLayoutProblems(web, "nextjs"), []);
    assert.deepEqual(turborepoLayoutProblems(api, "nestjs"), []);

    assert.equal(existsSync(join(web, TURBOREPO_LAYOUT.typescriptConfigDir, "package.json")), true);
    assert.equal(existsSync(join(web, TURBOREPO_LAYOUT.eslintConfigDir, "package.json")), true);
    assert.equal(existsSync(join(api, TURBOREPO_LAYOUT.apiContractDir, "openapi.json")), true);

    const webTurbo = JSON.parse(readFileSync(join(web, "turbo.json"), "utf8")) as { tasks: Record<string, unknown> };
    for (const task of TURBOREPO_LAYOUT.requiredTurboTasks) {
      assert.ok(webTurbo.tasks[task], "missing turbo task " + task);
    }

    const webCharter = readCharterSnapshot(web);
    const apiCharter = readCharterSnapshot(api);
    assert.equal(webCharter.some((slot) => slot.content.includes(TURBOREPO_LAYOUT.sourcePackage + "@" + TURBOREPO_LAYOUT.sourceVersion)), true);
    assert.equal(apiCharter.some((slot) => slot.content.includes(TURBOREPO_LAYOUT.apiContractDir)), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#281 layout gate rejects root app code, missing shared configs, missing turbo tasks, and non-prune Dockerfiles", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-281-violations-"));
  try {
    generateProductRepo(root, { name: "web", repo: "example/web", defaultBranch: "main", role: "frontend", stack: "nextjs", path: "web" });
    const web = join(root, "web");

    mkdirSync(join(web, "app"), { recursive: true });
    write(web, "app/page.tsx", "export default function RootPage() { return null; }\n");
    const rootViolation = turborepoLayoutProblems(web, "nextjs");
    assert.equal(rootViolation.some((line) => line.includes("must not live at the repository root (app/)")), true, rootViolation.join("\n"));
    rmSync(join(web, "app"), { recursive: true, force: true });

    const turboPath = join(web, "turbo.json");
    const turbo = JSON.parse(readFileSync(turboPath, "utf8")) as { tasks: Record<string, unknown> };
    delete turbo.tasks.typecheck;
    writeFileSync(turboPath, JSON.stringify(turbo, null, 2) + "\n");
    const taskViolation = turborepoLayoutProblems(web, "nextjs");
    assert.equal(taskViolation.some((line) => line.includes("turbo.json is missing required task typecheck")), true, taskViolation.join("\n"));

    const appPkgPath = join(web, "apps/web/package.json");
    const appPkg = JSON.parse(readFileSync(appPkgPath, "utf8")) as { devDependencies: Record<string, string> };
    delete appPkg.devDependencies[TURBOREPO_LAYOUT.eslintConfigPackage];
    writeFileSync(appPkgPath, JSON.stringify(appPkg, null, 2) + "\n");
    const configViolation = turborepoLayoutProblems(web, "nextjs");
    assert.equal(configViolation.some((line) => line.includes("must depend on " + TURBOREPO_LAYOUT.eslintConfigPackage)), true, configViolation.join("\n"));

    write(web, "Dockerfile", 'FROM node:22-alpine\nUSER node\nHEALTHCHECK CMD true\nCMD ["node", "server.js"]\n');
    const dockerViolation = turborepoLayoutProblems(web, "nextjs");
    assert.equal(dockerViolation.some((line) => line.includes("turbo prune")), true, dockerViolation.join("\n"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#281 gate requires Playwright journey tests with mobile viewport visibility for changed pages", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-281-playwright-"));
  try {
    generateProductRepo(root, { name: "web", repo: "example/web", defaultBranch: "main", role: "frontend", stack: "nextjs", path: "web" });
    const web = join(root, "web");
    const installed = spawnSync("pnpm", ["install", "--frozen-lockfile"], { cwd: web, encoding: "utf8", timeout: 180_000 });
    assert.equal(installed.status, 0, String(installed.stdout) + String(installed.stderr));
    git(web, "init", "-q", "-b", "main");
    git(web, "add", "-A");
    git(web, "commit", "-q", "-m", "seed");

    git(web, "checkout", "-q", "-b", "trio/feature");
    rmSync(join(web, "apps/web/tests/journey.spec.ts"));
    const missingSpec = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], { cwd: web, encoding: "utf8", timeout: 60_000 });
    assert.notEqual(missingSpec.status, 0);
    assert.match(String(missingSpec.stdout) + String(missingSpec.stderr), /Playwright journey tests/);

    write(
      web,
      "apps/web/tests/journey.spec.ts",
      'import { test, expect } from "@playwright/test";\ntest("desktop only", async ({ page }) => { await page.goto("/"); await expect(page.locator("h1")).toBeVisible(); });\n',
    );
    const missingMobile = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], { cwd: web, encoding: "utf8", timeout: 60_000 });
    assert.notEqual(missingMobile.status, 0);
    assert.match(String(missingMobile.stdout) + String(missingMobile.stderr), /mobile viewport check/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#281 #278 sibling contract checker reads packages/api-contract/openapi.json and apps/<name> calls", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-281-contracts-"));
  try {
    generateProductRepo(root, { name: "web", repo: "example/web", defaultBranch: "main", role: "frontend", stack: "nextjs", path: "products/web" });
    generateProductRepo(root, { name: "api", repo: "example/api", defaultBranch: "main", role: "backend", stack: "nestjs", path: "products/api" });
    const web = join(root, "products/web");
    const api = join(root, "products/api");

    prepareSiblingContracts(web);
    prepareSiblingContracts(api);
    assert.deepEqual(siblingContractProblems(web), []);
    assert.deepEqual(siblingContractProblems(api), []);

    write(
      web,
      "apps/web/app/bad/page.tsx",
      '"use client";\nexport default function BadPage() {\n  const load = async () => { const r = await fetch("/items"); const d = await r.json(); return d.missingField; };\n  return load;\n}\n',
    );
    prepareSiblingContracts(web);
    prepareSiblingContracts(api);
    const webProblems = siblingContractProblems(web);
    const apiProblems = siblingContractProblems(api);
    assert.equal(webProblems.some((line) => line.includes("reads response field missingField")), true, webProblems.join("\n"));
    assert.equal(apiProblems.some((line) => line.includes("reads response field missingField")), true, apiProblems.join("\n"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#281 starters generate bounded-context modules when contexts are provided", () => {
  const webFiles = nextjsAdapter.scaffold({ name: "web", role: "frontend", contexts: ["billing", "support"] });
  const apiFiles = nestjsAdapter.scaffold({ name: "api", role: "backend", contexts: ["billing", "support"] });
  assert.equal(webFiles.some((file) => file.path === "apps/web/app/billing/page.tsx"), true);
  assert.equal(webFiles.some((file) => file.path === "apps/web/app/support/page.tsx"), true);
  assert.equal(apiFiles.some((file) => file.path === "apps/api/src/billing/billing.controller.ts"), true);
  assert.equal(apiFiles.some((file) => file.path === "apps/api/src/support/support.controller.ts"), true);
});

test("#281 page discovery under apps/<name>/app enforces changed-page journey tests and shared navigation links", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-281-pages-"));
  try {
    generateProductRepo(root, { name: "web", repo: "example/web", defaultBranch: "main", role: "frontend", stack: "nextjs", path: "web" });
    const web = join(root, "web");
    assert.equal(existsSync(join(web, "app")), false);
    assert.equal(existsSync(join(web, "next.config.js")), false);
    git(web, "init", "-q", "-b", "main");
    git(web, "add", "-A");
    git(web, "commit", "-q", "-m", "seed");

    git(web, "checkout", "-q", "-b", "trio/add-reports");
    write(
      web,
      "apps/web/app/reports/page.tsx",
      'export default function ReportsPage() { return <main><h1>Reports</h1></main>; }\n',
    );
    write(
      web,
      "apps/web/tests/home.test.js",
      readFileSync(join(web, "apps/web/tests/home.test.js"), "utf8") +
        '\ntest("reports page exists", () => { assert.equal(true, true); });\n',
    );
    const missingJourney = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], { cwd: web, encoding: "utf8", timeout: 60_000 });
    assert.notEqual(missingJourney.status, 0);
    assert.match(
      String(missingJourney.stdout) + String(missingJourney.stderr),
      /delivery changed user-facing page \/reports, but no Playwright journey test navigates to \/reports/,
    );

    const gateScript = readFileSync(join(web, "scripts/trio-product-gate.mjs"), "utf8");
    const from = gateScript.indexOf("var trioVisualProblems = [];");
    const to = gateScript.indexOf("const tla = files.filter", from);
    assert.ok(from > 0 && to > from);
    const layoutPath = join(web, "apps/web/app/layout.tsx");
    const originalLayout = readFileSync(layoutPath, "utf8");
    writeFileSync(
      layoutPath,
      originalLayout.replace("<body>", '<body><nav><a href="/">Home</a><a href="/missing">Missing</a></nav>'),
    );
    const harness = [
      'import { existsSync, readdirSync, readFileSync } from "node:fs";',
      'import { join, relative } from "node:path";',
      "const root = process.argv[2];",
      'const files = [join(root, "apps/web/app/layout.tsx"), join(root, "apps/web/app/page.tsx"), join(root, "apps/web/app/reports/page.tsx")];',
      gateScript.slice(from, to),
      "console.log(JSON.stringify({ routes: trioPageRoutes.map((p) => p.route), problems: trioVisualProblems }));",
    ].join("\n");
    const harnessPath = join(root, "check-discovery.mjs");
    writeFileSync(harnessPath, harness);
    const probe = spawnSync(process.execPath, [harnessPath, web], { encoding: "utf8", timeout: 30_000 });
    assert.equal(probe.status, 0, String(probe.stderr));
    const parsed = JSON.parse(String(probe.stdout)) as { routes: string[]; problems: string[] };
    assert.deepEqual(parsed.routes, ["/", "/reports"]);
    assert.equal(parsed.problems.some((line) => line.includes("does not link to these pages")), false, parsed.problems.join("\n"));
    assert.equal(parsed.problems.some((line) => line.includes("links to /missing which has no page")), true, parsed.problems.join("\n"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

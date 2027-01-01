import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { main } from "../../../packages/cli/src/cli.ts";
import { generateWorkspaceProducts } from "../src/generate-products.ts";
import { resetProductRepo } from "../src/reset-product.ts";
import { linkBrowserCheckers } from "./fixture-browser-checkers.ts";

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=seed", "-c", "user.email=seed@localhost", ...args], { cwd, encoding: "utf8" }).trim();

const write = (root: string, rel: string, text: string): void => {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

function gate(cwd: string, env: NodeJS.ProcessEnv = {}): { status: number | null; out: string } {
  const ran = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], {
    cwd,
    encoding: "utf8",
    timeout: 600_000,
    env: { ...process.env, NODE_PATH: join(process.cwd(), "node_modules"), ...env },
  });
  return { status: ran.status, out: String(ran.stdout ?? "") + String(ran.stderr ?? "") };
}

function teamConfig(root: string): void {
  write(root, "config/teams/team-a/team.yaml", ["targetRepos:", "  - name: web", "    repo: example/web", "    defaultBranch: main", "    ownedPaths:", '      - "apps/web/app/billing/**"', ""].join("\n"));
  write(root, "config/teams/team-b/team.yaml", ["targetRepos:", "  - name: web", "    repo: example/web", "    defaultBranch: main", "    ownedPaths:", '      - "apps/web/app/support/**"', ""].join("\n"));
}

function workspace(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  write(root, "trio.config.yaml", ["products:", "  - name: web", "    repo: example/web", "    defaultBranch: main", "    role: frontend", "    stack: nextjs", "    path: products/web", "    contexts:", "      - billing", "      - support", ""].join("\n"));
  teamConfig(root);
  generateWorkspaceProducts(root);
  return root;
}

test("generated product gate scripts parse with node --check", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-r3-check-"));
  try {
    write(root, "trio.config.yaml", ["products:", "  - name: web", "    repo: example/web", "    role: frontend", "    stack: nextjs", "    path: web", "  - name: api", "    repo: example/api", "    role: backend", "    stack: nestjs", "    path: api", ""].join("\n"));
    generateWorkspaceProducts(root);
    for (const name of ["web", "api"]) {
      const checked = spawnSync(process.execPath, ["--check", join(root, name, "scripts/trio-product-gate.mjs")], { encoding: "utf8" });
      assert.equal(checked.status, 0, checked.stderr);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("committed path ownership is enforced on a clean clone and a deleted config fails closed", () => {
  const root = workspace("trio-r3-own-");
  try {
    const web = join(root, "products/web");
    assert.equal(existsSync(join(web, ".trio/path-ownership.json")), true);
    const ownership = JSON.parse(readFileSync(join(web, ".trio/path-ownership.json"), "utf8")) as { teams: { team: string }[] };
    assert.deepEqual(ownership.teams.map((entry) => entry.team).sort(), ["team-a", "team-b"]);
    git(web, "init", "-q", "-b", "main");
    git(web, "add", "-A");
    git(web, "commit", "-q", "-m", "seed");
    assert.match(git(web, "ls-files", ".trio/path-ownership.json"), /path-ownership/);
    const bare = join(root, "origin.git");
    git(root, "clone", "-q", "--bare", web, bare);

    const cross = join(root, "clone-cross");
    git(root, "clone", "-q", bare, cross);
    assert.equal(readFileSync(join(cross, ".git/info/exclude"), "utf8").includes("path-ownership"), false);
    git(cross, "checkout", "-q", "-b", "trio/team-a/cross");
    write(cross, "apps/web/app/support/page.tsx", readFileSync(join(cross, "apps/web/app/support/page.tsx"), "utf8") + "\nexport const changed = 1;\n");
    write(cross, "apps/web/tests/support.test.js", 'const { test } = require("node:test");\ntest("support", () => {});\n');
    const crossGate = gate(cross);
    assert.notEqual(crossGate.status, 0);
    assert.match(crossGate.out, /apps\/web\/app\/support\/page\.tsx is outside team team-a's owned paths \(owned by team-b\)/);

    const owned = join(root, "clone-owned");
    git(root, "clone", "-q", bare, owned);
    git(owned, "checkout", "-q", "-b", "trio/team-a/owned");
    write(owned, "apps/web/app/billing/page.tsx", readFileSync(join(owned, "apps/web/app/billing/page.tsx"), "utf8") + "\nexport const changed = 1;\n");
    const ownedGate = gate(owned);
    assert.doesNotMatch(ownedGate.out, /owned paths|path-ownership|delivering team/);

    const deleted = join(root, "clone-deleted");
    git(root, "clone", "-q", bare, deleted);
    git(deleted, "checkout", "-q", "-b", "trio/team-a/deleted");
    rmSync(join(deleted, ".trio/path-ownership.json"));
    write(deleted, "apps/web/app/support/page.tsx", readFileSync(join(deleted, "apps/web/app/support/page.tsx"), "utf8") + "\nexport const changed = 2;\n");
    const deletedGate = gate(deleted);
    assert.notEqual(deletedGate.status, 0);
    assert.match(deletedGate.out, /\.trio\/path-ownership\.json is missing/);

    const unknown = join(root, "clone-unknown");
    git(root, "clone", "-q", bare, unknown);
    git(unknown, "checkout", "-q", "-b", "feature/no-team");
    write(unknown, "apps/web/app/support/page.tsx", readFileSync(join(unknown, "apps/web/app/support/page.tsx"), "utf8") + "\nexport const changed = 3;\n");
    const unknownGate = gate(unknown);
    assert.notEqual(unknownGate.status, 0);
    assert.match(unknownGate.out, /delivering team is unknown/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the starter commits pnpm-lock.yaml and the gate fails when it is missing or stale", () => {
  const root = workspace("trio-r3-lock-");
  try {
    const web = join(root, "products/web");
    assert.equal(existsSync(join(web, "pnpm-lock.yaml")), true);
    assert.match(readFileSync(join(web, "Dockerfile"), "utf8"), /pnpm install --frozen-lockfile/);
    assert.doesNotMatch(readFileSync(join(web, "Dockerfile"), "utf8"), /--no-frozen-lockfile/);
    assert.match(readFileSync(join(web, ".github/workflows/trio-product-gate.yml"), "utf8"), /pnpm install --frozen-lockfile/);
    const ownershipPath = join(web, ".trio/path-ownership.json");
    const ownership = JSON.parse(readFileSync(ownershipPath, "utf8")) as { defaultOwner?: string };
    ownership.defaultOwner = "team-a";
    writeFileSync(ownershipPath, JSON.stringify(ownership, null, 2) + "\n");
    git(web, "init", "-q", "-b", "main");
    git(web, "add", "-A");
    git(web, "commit", "-q", "-m", "seed");
    git(web, "checkout", "-q", "-b", "trio/team-a/lockfile");
    assert.match(git(web, "ls-files", "pnpm-lock.yaml"), /pnpm-lock/);
    const installed = spawnSync("pnpm", ["install", "--frozen-lockfile"], { cwd: web, encoding: "utf8", timeout: 300_000 });
    assert.equal(installed.status, 0, String(installed.stdout) + String(installed.stderr));

    const pkgPath = join(web, "apps/web/package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { dependencies: Record<string, string> };
    pkg.dependencies["left-pad"] = "1.3.0";
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
    const testPath = join(web, "apps/web/tests/lockfile.test.js");
    mkdirSync(dirname(testPath), { recursive: true });
    writeFileSync(testPath, "const { test } = require(\"node:test\");\ntest(\"lockfile\", () => {});\n");
    const stale = gate(web);
    assert.notEqual(stale.status, 0);
    assert.match(stale.out, /pnpm-lock\.yaml is out of date/);
    git(web, "checkout", "-q", "--", "apps/web/package.json");
    rmSync(testPath);

    rmSync(join(web, "pnpm-lock.yaml"));
    const missing = gate(web);
    assert.notEqual(missing.status, 0);
    assert.match(missing.out, /pnpm-lock\.yaml is missing/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("trio generate --reset regenerates a product as a new commit and refuses dirty trees and missing confirmation", async () => {
  const root = workspace("trio-r3-reset-");
  const saved = { name: process.env.GIT_AUTHOR_NAME, email: process.env.GIT_AUTHOR_EMAIL, cname: process.env.GIT_COMMITTER_NAME, cemail: process.env.GIT_COMMITTER_EMAIL };
  try {
    process.env.GIT_AUTHOR_NAME = "seed";
    process.env.GIT_AUTHOR_EMAIL = "seed@localhost";
    process.env.GIT_COMMITTER_NAME = "seed";
    process.env.GIT_COMMITTER_EMAIL = "seed@localhost";
    const web = join(root, "products/web");
    git(web, "init", "-q", "-b", "main");
    git(web, "config", "user.name", "seed");
    git(web, "config", "user.email", "seed@localhost");
    git(web, "add", "-A");
    git(web, "commit", "-q", "-m", "seed");
    write(web, "apps/web/app/page.tsx", "export default function Page() { return <main><h1>Changed</h1></main>; }\n");
    write(web, "custom.txt", "keep?\n");
    git(web, "add", "-A");
    git(web, "commit", "-q", "-m", "product work");
    const before = git(web, "rev-parse", "HEAD");

    write(web, "dirty.txt", "dirty\n");
    const dirty = await resetProductRepo({ root, product: "web", yes: true });
    assert.equal(dirty.status, 1);
    assert.match(dirty.message, /uncommitted changes/);
    assert.equal(existsSync(join(web, "dirty.txt")), true);
    rmSync(join(web, "dirty.txt"));

    const unconfirmed = await resetProductRepo({ root, product: "web", yes: false, confirm: async () => "wrong" });
    assert.equal(unconfirmed.status, 1);
    assert.match(unconfirmed.message, /not confirmed/);
    assert.equal(existsSync(join(web, "custom.txt")), true);

    const unknown = await resetProductRepo({ root, product: "nope", yes: true });
    assert.equal(unknown.status, 1);

    const confirmed = await resetProductRepo({ root, product: "web", yes: false, confirm: async () => "web" });
    assert.equal(confirmed.status, 0, confirmed.message);
    assert.equal(existsSync(join(web, "custom.txt")), false);
    assert.doesNotMatch(readFileSync(join(web, "apps/web/app/page.tsx"), "utf8"), /Changed/);
    assert.equal(existsSync(join(web, "pnpm-lock.yaml")), true);
    assert.equal(git(web, "rev-parse", "HEAD~1"), before);
    assert.equal(git(web, "status", "--porcelain"), "");
    assert.match(git(web, "log", "-1", "--format=%s"), /Reset web from the current starter/);
    assert.equal(git(web, "log", "-1", "--format=%an"), "seed");

    const cli = await main(["generate", "--reset", "web", "--yes", "--dir", root]);
    assert.equal(cli, 0);
  } finally {
    for (const [key, value] of [["GIT_AUTHOR_NAME", saved.name], ["GIT_AUTHOR_EMAIL", saved.email], ["GIT_COMMITTER_NAME", saved.cname], ["GIT_COMMITTER_EMAIL", saved.cemail]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("the gate runs Playwright journey specs against the live app at 390px and fails with the failing test names", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-r3-journey-"));
  write(root, "trio.config.yaml", ["products:", "  - name: web", "    repo: example/web", "    defaultBranch: main", "    role: frontend", "    stack: nextjs", "    path: products/web", ""].join("\n"));
  generateWorkspaceProducts(root);
  try {
    const web = join(root, "products/web");
    git(web, "init", "-q", "-b", "main");
    git(web, "add", "-A");
    git(web, "commit", "-q", "-m", "seed");
    git(web, "checkout", "-q", "-b", "trio/feature/journey");
    const installed = spawnSync("pnpm", ["install", "--frozen-lockfile"], { cwd: web, encoding: "utf8", timeout: 300_000 });
    assert.equal(installed.status, 0, String(installed.stdout) + String(installed.stderr));
    write(web, "apps/web/app/page.tsx", readFileSync(join(web, "apps/web/app/page.tsx"), "utf8") + "\n");
    write(web, "apps/web/tests/home.test.js", 'const { test } = require("node:test");\ntest("billing", () => {});\n');
    const good = gate(web);
    assert.equal(good.status, 0, good.out);
    assert.match(good.out, /trio-product-gate: ok/);

    const specPath = join(web, "apps/web/tests/journey.spec.ts");
    const original = readFileSync(specPath, "utf8");
    writeFileSync(
      specPath,
      [
        'import { expect, test } from "@playwright/test";',
        "",
        'test("home page shows primary result without scrolling on mobile viewport", async ({ page }) => {',
        "  await page.setViewportSize({ width: 390, height: 844 });",
        '  await page.goto("/");',
        '  await expect(page.getByText("This text is not on the page")).toBeVisible();',
        '  const box = await page.getByRole("heading").boundingBox();',
        "  const viewport = page.viewportSize();",
        "  expect(box).not.toBeNull();",
        "  expect(viewport).not.toBeNull();",
        "});",
        "",
      ].join("\n"),
    );
    const bad = gate(web);
    assert.notEqual(bad.status, 0);
    assert.match(bad.out, /Playwright journey tests failed against the live app/);
    assert.match(bad.out, /\[mobile-390\] › tests\/journey\.spec\.ts:\d+:\d+ › home page shows primary result without scrolling on mobile viewport/);
    writeFileSync(specPath, original);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a context team delivers a new page, nav entry, journey spec and API endpoint inside its own paths and the full gate passes", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-r4-context-"));
  try {
    write(root, "trio.config.yaml", ["products:", "  - name: web", "    repo: example/web", "    defaultBranch: main", "    role: frontend", "    stack: nextjs", "    path: products/web", "    contexts:", "      - billing", "      - support", "  - name: api", "    repo: example/api", "    defaultBranch: main", "    role: backend", "    stack: nestjs", "    path: products/api", "    contexts:", "      - billing", "      - support", ""].join("\n"));
    write(root, "config/teams/team-a/team.yaml", ["targetRepos:", "  - name: web", "    repo: example/web", "    defaultBranch: main", "    ownedPaths:", '      - "apps/web/app/billing/**"', "  - name: api", "    repo: example/api", "    defaultBranch: main", "    ownedPaths:", '      - "apps/api/src/billing/**"', ""].join("\n"));
    write(root, "config/teams/team-b/team.yaml", ["targetRepos:", "  - name: web", "    repo: example/web", "    defaultBranch: main", "    ownedPaths:", '      - "apps/web/app/support/**"', "  - name: api", "    repo: example/api", "    defaultBranch: main", "    ownedPaths:", '      - "apps/api/src/support/**"', ""].join("\n"));
    generateWorkspaceProducts(root);
    const web = join(root, "products/web");
    const api = join(root, "products/api");
    const webOwnership = JSON.parse(readFileSync(join(web, ".trio/path-ownership.json"), "utf8")) as { teams: { team: string; paths: string[] }[] };
    const teamA = webOwnership.teams.find((entry) => entry.team === "team-a");
    assert.ok(teamA?.paths.includes("apps/web/tests/billing/**"), JSON.stringify(webOwnership));
    assert.ok(teamA?.paths.includes("apps/web/e2e/billing/**"), JSON.stringify(webOwnership));
    const apiOwnership = JSON.parse(readFileSync(join(api, ".trio/path-ownership.json"), "utf8")) as { teams: { team: string; paths: string[] }[] };
    const apiTeamA = apiOwnership.teams.find((entry) => entry.team === "team-a");
    assert.ok(apiTeamA?.paths.includes("apps/api/tests/billing/**"), JSON.stringify(apiOwnership));
    assert.ok(apiTeamA?.paths.includes("apps/api/test/billing/**"), JSON.stringify(apiOwnership));
    assert.equal(existsSync(join(web, "apps/web/app/billing/nav.ts")), true);
    assert.match(readFileSync(join(web, "apps/web/app/layout.tsx"), "utf8"), /<ContextNav \/>/);

    for (const repo of [web, api]) {
      git(repo, "init", "-q", "-b", "main");
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "seed");
      const installed = spawnSync("pnpm", ["install", "--frozen-lockfile"], { cwd: repo, encoding: "utf8", timeout: 300_000 });
      assert.equal(installed.status, 0, String(installed.stdout) + String(installed.stderr));
      linkBrowserCheckers(repo);
      linkBrowserCheckers(join(repo, "apps/web"));
      linkBrowserCheckers(join(repo, "apps/api"));
    }

    git(web, "checkout", "-q", "-b", "trio/team-a/history");
    write(web, "apps/web/app/billing/history/page.tsx", 'export default function BillingHistoryPage() {\n  return (\n    <section className="hero">\n      <h1>Billing history</h1>\n      <p>Past invoices for this account.</p>\n    </section>\n  );\n}\n');
    write(web, "apps/web/app/billing/nav.ts", 'export const nav = [\n  { href: "/billing", label: "Billing" },\n  { href: "/billing/history", label: "Billing history" },\n];\n');
    write(web, "apps/web/tests/billing/history.spec.ts", [
      'import { expect, test } from "@playwright/test";',
      "",
      'test("billing history is reachable from the shared navigation on mobile", async ({ page }) => {',
      "  await page.setViewportSize({ width: 390, height: 844 });",
      '  await page.goto("/billing/history");',
      '  await page.goto("/");',
      '  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Billing history" }).click();',
      '  await expect(page).toHaveURL(/\\/billing\\/history$/);',
      '  const heading = page.getByRole("heading", { name: "Billing history" });',
      "  await expect(heading).toBeVisible();",
      "  const box = await heading.boundingBox();",
      "  const viewport = page.viewportSize();",
      "  expect(box).not.toBeNull();",
      "  expect(viewport).not.toBeNull();",
      "});",
      "",
    ].join("\n"));
    const webGate = gate(web);
    assert.equal(webGate.status, 0, webGate.out);
    assert.match(webGate.out, /trio-product-gate: ok/);

    git(api, "checkout", "-q", "-b", "trio/team-a/history");
    const controller = join(api, "apps/api/src/billing/billing.controller.ts");
    writeFileSync(controller, readFileSync(controller, "utf8").replace("  @Get()\n  status()", '  @Get("history")\n  history() {\n    return { context: "billing", history: [] };\n  }\n\n  @Get()\n  status()'));
    write(api, "apps/api/tests/billing/history.test.js", 'const assert = require("node:assert/strict");\nconst { test } = require("node:test");\n\ntest("billing history endpoint returns an empty history", () => {\n  assert.deepEqual({ context: "billing", history: [] }.history, []);\n});\n');
    const apiGate = gate(api);
    assert.equal(apiGate.status, 0, apiGate.out);
    assert.match(apiGate.out, /trio-product-gate: ok/);

    git(web, "checkout", "-q", "-b", "trio/team-a/other");
    write(web, "apps/web/app/support/page.tsx", readFileSync(join(web, "apps/web/app/support/page.tsx"), "utf8") + "\nexport const changed = 1;\n");
    const other = gate(web);
    assert.notEqual(other.status, 0);
    assert.match(other.out, /apps\/web\/app\/support\/page\.tsx is outside team team-a's owned paths \(owned by team-b\)/);
    git(web, "checkout", "-q", "--", ".");
    rmSync(join(web, "apps/web/app/support/page.tsx"), { force: false });
    git(web, "checkout", "-q", "trio/team-a/history");

    git(web, "checkout", "-q", "-b", "trio/team-a/layout");
    write(web, "apps/web/app/layout.tsx", readFileSync(join(web, "apps/web/app/layout.tsx"), "utf8") + "\n");
    const layout = gate(web);
    assert.notEqual(layout.status, 0);
    assert.match(layout.out, /apps\/web\/app\/layout\.tsx is not covered by any path ownership pattern and defaultOwner is not set/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failing Playwright journey spec under e2e/<context>/ fails the gate and a passing one passes", () => {
  const root = workspace("trio-r4-e2e-");
  try {
    const web = join(root, "products/web");
    const pwConfig = readFileSync(join(web, "apps/web/playwright.config.mjs"), "utf8");
    assert.match(pwConfig, /e2e\/\*\*\/\*\.\{spec,journey\}\.\{ts,tsx,js,mjs\}/);
    git(web, "init", "-q", "-b", "main");
    git(web, "add", "-A");
    git(web, "commit", "-q", "-m", "seed");
    const installed = spawnSync("pnpm", ["install", "--frozen-lockfile"], { cwd: web, encoding: "utf8", timeout: 300_000 });
    assert.equal(installed.status, 0, String(installed.stdout) + String(installed.stderr));

    git(web, "checkout", "-q", "-b", "trio/team-a/e2e-journey");
    write(
      web,
      "apps/web/app/billing/invoices/page.tsx",
      'export default function InvoicesPage() {\n  return (\n    <section className="hero">\n      <h1>Invoices</h1>\n      <p>Recent billing invoices.</p>\n    </section>\n  );\n}\n',
    );
    write(
      web,
      "apps/web/app/billing/nav.ts",
      'export const nav = [\n  { href: "/billing", label: "Billing" },\n  { href: "/billing/invoices", label: "Invoices" },\n];\n',
    );
    write(
      web,
      "apps/web/e2e/billing/invoices.spec.ts",
      [
        'import { expect, test } from "@playwright/test";',
        "",
        'test("invoices page fails when asserting missing text on mobile", async ({ page }) => {',
        "  await page.setViewportSize({ width: 390, height: 844 });",
        '  await page.goto("/billing/invoices");',
        '  await expect(page.getByText("Missing invoice text")).toBeVisible();',
        '  const box = await page.getByRole("heading").boundingBox();',
        "  const viewport = page.viewportSize();",
        "  expect(box).not.toBeNull();",
        "  expect(viewport).not.toBeNull();",
        "});",
        "",
      ].join("\n"),
    );
    const bad = gate(web);
    assert.notEqual(bad.status, 0, bad.out);
    assert.match(bad.out, /Playwright journey tests failed against the live app/);
    assert.match(bad.out, /\[mobile-390\] › e2e\/billing\/invoices\.spec\.ts:\d+:\d+ › invoices page fails when asserting missing text on mobile/);

    write(
      web,
      "apps/web/e2e/billing/invoices.spec.ts",
      [
        'import { expect, test } from "@playwright/test";',
        "",
        'test("invoices page is reachable from the shared navigation on mobile", async ({ page }) => {',
        "  await page.setViewportSize({ width: 390, height: 844 });",
        '  await page.goto("/billing/invoices");',
        '  await page.goto("/");',
        '  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Invoices" }).click();',
        '  await expect(page).toHaveURL(/\\/billing\\/invoices$/);',
        '  const heading = page.getByRole("heading", { name: "Invoices" });',
        "  await expect(heading).toBeVisible();",
        "  const box = await heading.boundingBox();",
        "  const viewport = page.viewportSize();",
        "  expect(box).not.toBeNull();",
        "  expect(viewport).not.toBeNull();",
        "});",
        "",
      ].join("\n"),
    );
    const good = gate(web);
    assert.equal(good.status, 0, good.out);
    assert.match(good.out, /trio-product-gate: ok/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the gate rejects a journey spec placed outside the Playwright run locations", () => {
  const root = workspace("trio-r4-stray-");
  try {
    const web = join(root, "products/web");
    git(web, "init", "-q", "-b", "main");
    git(web, "add", "-A");
    git(web, "commit", "-q", "-m", "seed");
    git(web, "checkout", "-q", "-b", "trio/team-a/stray-spec");
    write(
      web,
      "apps/web/app/billing/stray.spec.ts",
      'import { test } from "@playwright/test";\ntest("stray", async ({ page }) => { await page.goto("/"); });\n',
    );
    const res = gate(web);
    assert.notEqual(res.status, 0, res.out);
    assert.match(res.out, /journey spec outside the Playwright run locations/);
    assert.match(res.out, /apps\/web\/app\/billing\/stray\.spec\.ts/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

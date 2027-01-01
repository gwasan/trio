import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { generateWorkspaceProducts } from "../src/generate-products.ts";
import { linkBrowserCheckers } from "./fixture-browser-checkers.ts";
import { gate, git, write } from "./audit-r3-support.ts";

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


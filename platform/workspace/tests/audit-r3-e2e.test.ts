import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { gate, git, workspace, write } from "./audit-r3-support.ts";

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


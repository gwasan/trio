import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { generateWorkspaceProducts } from "../src/generate-products.ts";
import { gate, git, write } from "./audit-r3-support.ts";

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

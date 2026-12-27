import { readFileSync } from "node:fs";

import { expect, test } from "@playwright/test";

function password(team: string): string {
  const text = readFileSync("test-results/portal.secret", "utf8");
  const line = text.split("\n").find((entry) => entry.startsWith(`team-${team}-password=`));
  const value = line?.slice(`team-${team}-password=`.length);
  if (value === undefined || value === "") {
    throw new Error(`Fix: test-results/portal.secret is missing team-${team}-password.`);
  }
  return value;
}

async function signIn(page: import("@playwright/test").Page, team: string): Promise<void> {
  await page.goto(`/team/${team}`);
  await page.getByLabel("Password").fill(password(team));
  await page.getByRole("button", { name: "Open workspace" }).click();
  await expect(page.getByRole("heading", { name: `${team} workspace` })).toBeVisible();
}

async function goView(page: import("@playwright/test").Page, name: string): Promise<void> {
  const width = page.viewportSize()?.width ?? 1280;
  if (width < 768) await page.getByRole("button", { name: "Open menu" }).click();
  await page.getByRole("button", { name, exact: true }).click();
}

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 390, height: 844 },
]) {
  test(`Memory graph container fits ${viewport.width}x${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await signIn(page, "payments");
    await goView(page, "Memory & Bots");
    await page.getByRole("button", { name: "Graph", exact: true }).click();
    await expect(page.locator(".memory-graph")).toBeVisible();
    await page.getByRole("button", { name: "Fit to view", exact: true }).click();
    await expect(page.locator(".memory-graph svg.memory-svg")).toBeVisible();
    await page.locator(".memory-toolbar.graph-zoom").evaluate((node) => {
      const target = node as unknown as { scrollIntoView: (opts: { block: string }) => void };
      target.scrollIntoView({ block: "start" });
    });
    await expect
      .poll(async () => {
        const graph = await page.locator(".memory-graph").boundingBox();
        const fit = await page.getByRole("button", { name: "Fit to view", exact: true }).boundingBox();
        if (graph === null || fit === null) return false;
        return (
          fit.y >= 0 &&
          graph.y >= 0 &&
          fit.y + fit.height <= viewport.height &&
          graph.y + graph.height <= viewport.height
        );
      })
      .toBe(true);
  });
}

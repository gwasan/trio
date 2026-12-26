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

async function assertNoOverflow(page: import("@playwright/test").Page): Promise<void> {
  const overflow = await page.locator("html").evaluate((root) => {
    const node = root as unknown as { scrollWidth: number; clientWidth: number };
    return { scrollWidth: node.scrollWidth, clientWidth: node.clientWidth };
  });
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);
}

function watchErrors(page: import("@playwright/test").Page): { consoleErrors: string[]; pageErrors: string[] } {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => {
    pageErrors.push(error.message);
  });
  return { consoleErrors, pageErrors };
}

for (const viewport of [
  { width: 360, height: 800 },
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
]) {
  test(`workspace memory tree, timeline, and graph fit ${viewport.width}x${viewport.height}`, async ({ page }) => {
    const errors = watchErrors(page);
    await page.setViewportSize(viewport);
    await signIn(page, "payments");
    await page.getByLabel("Message").fill("Remember the harbour refund rule");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByText("Saved to team memory.").first()).toBeVisible();

    await goView(page, "Memory & Bots");
    await expect(page.getByRole("heading", { name: "Spend and usage" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Tree", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Timeline", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Graph", exact: true })).toBeVisible();

    const memory = page.locator("#panel-bots");
    await expect(memory.getByRole("heading", { name: "Product & Charter" })).toBeVisible();
    await expect(memory.getByText("harbour refund").first()).toBeVisible();
    await assertNoOverflow(page);

    await page.getByRole("button", { name: "Timeline", exact: true }).click();
    await expect(page.locator("[data-memory-view='timeline']")).toBeVisible();
    await expect(memory.getByText("harbour refund").first()).toBeVisible();
    await assertNoOverflow(page);

    await page.getByRole("button", { name: "Graph", exact: true }).click();
    await expect(page.locator("[data-memory-view='graph']")).toBeVisible();
    await expect(memory.locator(".memory-graph svg")).toBeVisible();
    await expect(memory.locator("[data-memory-node]").first()).toBeVisible();
    await memory.locator("[data-memory-node]").first().click();
    await expect(page.getByRole("button", { name: "Edit", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Archive", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Bulk Purge", exact: true }).first()).toBeVisible();
    await assertNoOverflow(page);

    await page.getByLabel("Search memory").fill("harbour");
    await page.getByLabel("Search memory").press("Enter");
    await expect(memory.getByText("harbour refund").first()).toBeVisible();
    await assertNoOverflow(page);

    expect(errors.pageErrors).toEqual([]);
    expect(errors.consoleErrors).toEqual([]);
  });
}

test("orders sees a fact remembered by payments in workspace memory", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, "payments");
  await page.getByLabel("Message").fill("Remember the shared charter mission");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText("Saved to team memory.").first()).toBeVisible();

  await signIn(page, "orders");
  await goView(page, "Memory & Bots");
  await expect(page.locator("#panel-bots").getByText("shared charter mission").first()).toBeVisible();
  await assertNoOverflow(page);
});

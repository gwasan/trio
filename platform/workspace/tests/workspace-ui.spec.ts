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
  await page.getByRole("button", { name: "Open" }).click();
  await expect(page.getByRole("heading", { name: `${team} workspace` })).toBeVisible();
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
  test(`workspace tabs, pagination, archive, and memory views fit ${viewport.width}x${viewport.height}`, async ({ page }) => {
    const errors = watchErrors(page);
    await page.setViewportSize(viewport);
    await page.goto("/");
    await assertNoOverflow(page);
    await signIn(page, "payments");
    await expect(page.getByRole("button", { name: "Chat", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Tasks", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Changes", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Bots & Memory", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeVisible();
    await assertNoOverflow(page);

    await page.locator("#message").fill("Add a receipt note on the fare");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByRole("button", { name: /Approve and build/ }).first()).toBeVisible();
    await expect(page.locator("#chat-form")).toBeVisible();
    await page.locator("#chat-toolbar").getByRole("button", { name: "Load earlier" }).click();
    await expect(page.locator("#chat-log .bubble").first()).toBeVisible();
    const chatPick = page.locator("#chat-log").getByLabel("Select chat item").first();
    await chatPick.check();
    await page.locator("#chat-toolbar").getByRole("button", { name: "Archive selected" }).click();
    await page.locator("#chat-toolbar").getByRole("button", { name: "Show archived" }).click();
    await expect(page.locator("#chat-toolbar").getByRole("button", { name: "Hide archived" })).toBeVisible();
    await expect(page.locator("#chat-log .bubble").first()).toBeVisible();
    await page.locator("#chat-toolbar").getByRole("button", { name: "Hide archived" }).click();
    await assertNoOverflow(page);

    await page.getByRole("button", { name: "Tasks", exact: true }).click();
    await expect(page.getByLabel("Search tasks")).toBeVisible();
    await page.locator("#task-pager").getByRole("button", { name: "Load more" }).click();
    await expect(page.locator("#task-pager")).toContainText("Showing");
    await page.locator("#task-toolbar").getByRole("button", { name: "Show archived" }).click();
    await expect(page.locator("#task-toolbar").getByRole("button", { name: "Hide archived" })).toBeVisible();
    await page.locator("#task-toolbar").getByRole("button", { name: "Hide archived" }).click();
    await assertNoOverflow(page);

    await page.getByRole("button", { name: "Changes", exact: true }).click();
    await expect(page.getByLabel("Search changes")).toBeVisible();
    await page.locator("#change-pager").getByRole("button", { name: "Load more" }).click();
    await expect(page.locator("#change-pager")).toContainText("Showing");
    await page.locator("#change-toolbar").getByRole("button", { name: "Show archived" }).click();
    await expect(page.locator("#change-toolbar").getByRole("button", { name: "Hide archived" })).toBeVisible();
    await page.locator("#change-toolbar").getByRole("button", { name: "Hide archived" }).click();
    await page.getByRole("button", { name: "Flow Graph", exact: true }).click();
    await expect(page.locator("[data-node='customer']")).toBeVisible();
    await assertNoOverflow(page);

    await page.getByRole("button", { name: "Bots & Memory", exact: true }).click();
    await expect(page.getByRole("button", { name: "Tree", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Timeline", exact: true }).click();
    await expect(page.locator("[data-memory-view='timeline']")).toBeVisible();
    await page.getByRole("button", { name: "Graph", exact: true }).click();
    await expect(page.locator("[data-memory-view='graph']")).toBeVisible();
    await page.getByRole("button", { name: "Tree", exact: true }).click();
    await expect(page.locator("[data-memory-view='tree']")).toBeVisible();
    await page.locator("#panel-bots").getByRole("button", { name: "Next" }).click();
    await expect(page.locator("[data-memory-view='tree']")).toBeVisible();
    await assertNoOverflow(page);

    expect(errors.pageErrors).toEqual([]);
    expect(errors.consoleErrors).toEqual([]);
  });
}

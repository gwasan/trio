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

test("ranked option cards persist across reload and custom bots stay on this team", async ({ page }) => {
  await signIn(page, "payments");
  await page.getByLabel("Message").fill("Add a receipt note on the fare");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const choice = page.getByRole("button", { name: /Ask me later|Approve and build/ });
  await expect(choice.first()).toBeVisible();
  const later = page.getByRole("button", { name: /Ask me later/ });
  if (await later.count()) await later.last().click();
  await expect(page.getByRole("button", { name: /Approve and build/ }).first()).toBeVisible();
  await expect(page.locator("#chat-log [data-rank='1'] .badge-rec").first()).toHaveText("Recommended");
  await page.getByRole("button", { name: /Approve and build/ }).last().click();
  await expect(page.getByText("Selected: Approve and build").first()).toBeVisible();
  await expect(page.getByText("approve-build", { exact: true })).toHaveCount(0);
  await expect(page.getByText(/local stub mode/i).first()).toBeVisible();
  await expect(page.getByRole("button", { name: /Merge and deploy/ })).toHaveCount(0);
  await page.reload();
  await expect(page.getByText("Selected: Approve and build").first()).toBeVisible();
  await expect(page.getByText(/local stub mode/i).first()).toBeVisible();
  await expect(page.getByRole("button", { name: /Merge and deploy/ })).toHaveCount(0);

  await page.getByLabel("Message").fill("add a site reliability bot that watches incidents");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByRole("button", { name: /Approve and add bot/ }).last()).toBeVisible();
  await page.getByRole("button", { name: /Approve and add bot/ }).last().click();
  await expect(page.getByRole("button", { name: /reliability/i }).first()).toBeVisible();
});

test("flow graph starts at Customer and supports expand, collapse, and connection toggles", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, "payments");
  await goView(page, "Changes");
  await page.getByRole("button", { name: "Flow Graph", exact: true }).click();
  await expect(page.getByRole("button", { name: "Expand all" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Collapse all" })).toBeVisible();
  const customer = page.locator("[data-node='customer']");
  await expect(customer).toBeVisible();
  await customer.scrollIntoViewIfNeeded();
  await expect(customer).toBeVisible();
  await expect(page.getByRole("heading", { name: "Customer", exact: true })).toBeVisible();
  const hide = page.getByRole("button", { name: "Hide connections" }).first();
  await hide.scrollIntoViewIfNeeded();
  await hide.click();
  await expect(page.getByRole("button", { name: "Show connections" }).first()).toBeVisible();
  await page.getByRole("button", { name: "Collapse all" }).click();
  await expect(page.locator("[data-node='customer']")).toBeVisible();
  await page.getByRole("button", { name: "Expand all" }).click();
  await expect(page.locator(".gnode").nth(1)).toBeVisible();
});

async function mobileViewportFits(page: import("@playwright/test").Page): Promise<boolean> {
  return (await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")) as boolean;
}

test("home and team pages stay within a 390px mobile viewport", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(page.locator('meta[name="viewport"]')).toHaveAttribute("content", /width=device-width/);
  expect(await mobileViewportFits(page)).toBe(true);
  await signIn(page, "payments");
  await expect(page.locator('meta[name="viewport"]')).toHaveAttribute("content", /width=device-width/);
  expect(await mobileViewportFits(page)).toBe(true);
});

test("home and team pages stay within a 360px mobile viewport", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto("/");
  expect(await mobileViewportFits(page)).toBe(true);
  await signIn(page, "payments");
  expect(await mobileViewportFits(page)).toBe(true);
});

test("written handoff appears on the customer-first graph", async ({ page }) => {
  await signIn(page, "payments");
  await page.getByLabel("Message").fill("Need a cross-team handoff to orders for the receipt contract");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.getByRole("button", { name: /Create written handoff/ }).last().click();
  await expect(page.getByText("Wrote the cross-team handoff issue.").first()).toBeVisible();
  await goView(page, "Changes");
  await page.getByRole("button", { name: "Flow Graph", exact: true }).click();
  const customer = page.locator("[data-node='customer']");
  await expect(customer).toBeVisible();
  await customer.scrollIntoViewIfNeeded();
  await expect(customer).toBeVisible();
  await expect(page.getByRole("heading", { name: "Payments → Orders" }).first()).toBeVisible();
});

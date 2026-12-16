import { readFileSync, rmSync } from "node:fs";

import { expect, test } from "@playwright/test";

function password(): string {
  const text = readFileSync("test-results/portal.secret", "utf8");
  const line = text.split("\n").find((entry) => entry.startsWith("team-payments-password="));
  const value = line?.slice("team-payments-password=".length);
  if (value === undefined || value === "") {
    throw new Error("Fix: test-results/portal.secret is missing team-payments-password.");
  }
  return value;
}

test.afterAll(() => {
  rmSync("test-results/portal.secret", { force: true });
});

test("the payments screen shows the seeded fare and the chat panel", async ({ page }) => {
  const secret = password();
  await page.goto("/team/payments");
  await expect(page.getByRole("heading", { name: "Password" })).toBeVisible();
  await page.getByLabel("Password").fill("not-the-password");
  await page.getByRole("button", { name: "Open" }).click();
  await expect(page.getByRole("heading", { name: "Password" })).toBeVisible();
  await page.getByLabel("Password").fill(secret);
  await page.getByRole("button", { name: "Open" }).click();
  await expect(page.getByRole("heading", { name: "Payments" })).toBeVisible();
  await expect(page.getByRole("cell", { name: "pay_test_1001" })).toBeVisible();
  await expect(page.getByText("Test fare, harbour ferry")).toBeVisible();
  await expect(page.getByText("AUD 25.00")).toBeVisible();
  await expect(page.getByLabel("Chat with the chief of staff")).toBeVisible();
  await page.getByLabel("Message").fill("Refund the fare");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("The chief of staff will take this to the team.")).toBeVisible();
});

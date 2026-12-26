import { readFileSync, rmSync } from "node:fs";

import { expect, test } from "./browser-evidence.ts";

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

test("AC1", async ({ page }) => {
  const secret = password();
  await page.goto("/team/payments");
  await expect(page.getByRole("heading", { name: "Password" })).toBeVisible();
  await page.getByLabel("Password").fill("not-the-password");
  await page.getByRole("button", { name: "Open workspace" }).click();
  await expect(page.getByRole("heading", { name: "Password" })).toBeVisible();
  await page.getByLabel("Password").fill(secret);
  await page.getByRole("button", { name: "Open workspace" }).click();
  await expect(page.getByRole("heading", { name: "payments workspace" })).toBeVisible();
  await expect(page.getByText("No screen in this step.")).toHaveCount(0);
  await page.getByRole("button", { name: "Screen preview" }).click();
  await expect(page.getByRole("heading", { name: "Payments", exact: true })).toBeVisible();
  await expect(page.getByRole("cell", { name: "pay_test_1001" })).toBeVisible();
  await expect(page.getByText("Test fare, harbour ferry")).toBeVisible();
  await expect(page.getByText("AUD 25.00")).toBeVisible();
  await page.getByRole("button", { name: "Close inspector" }).click();
  await expect(page.getByLabel("Chat with the chief of staff")).toBeVisible();
  await expect(page.getByText("Message the chief of staff for payments.")).toBeVisible();
  await page.getByLabel("Message").fill("Add a receipt note on the fare");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByRole("button", { name: /Approve and build/ }).first()).toBeVisible();
});

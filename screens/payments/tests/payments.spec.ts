import { expect, test } from "@playwright/test";

test("the payments screen shows the seeded fare and the chat panel", async ({ page }) => {
  await page.goto("/team/payments");
  await expect(page.getByRole("heading", { name: "Payments" })).toBeVisible();
  await expect(page.getByRole("cell", { name: "pay_test_1001" })).toBeVisible();
  await expect(page.getByText("Test fare, harbour ferry")).toBeVisible();
  await expect(page.getByText("AUD 25.00")).toBeVisible();
  await expect(page.getByLabel("Chat with the chief of staff")).toBeVisible();
  await expect(page.getByText("No agent is connected in this step.")).toBeVisible();
});

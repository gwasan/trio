import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  retries: 0,
  forbidOnly: true,
  projects: [{ name: "chromium" }],
});

import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";

const reporter = fileURLToPath(new URL("../../../src/fail-on-skip-reporter.ts", import.meta.url));

export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  retries: 0,
  forbidOnly: true,
  reporter: [["list"], [reporter]],
  projects: [{ name: "chromium" }],
});

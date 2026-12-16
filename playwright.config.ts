import { execSync } from "node:child_process";
import { defineConfig, devices } from "@playwright/test";

const port = 8080;
const baseURL = `http://127.0.0.1:${port}`;
const sha = execSync("git rev-parse HEAD", { encoding: "utf8" }).trim();

export default defineConfig({
  testDir: "./screens/payments/tests",
  testMatch: "*.spec.ts",
  outputDir: `test-results/${sha}`,
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  reporter: [
    ["list"],
    ["./platform/gate/src/fail-on-skip-reporter.ts"],
    ["./screens/payments/tests/browser-evidence.ts"],
    ["json", { outputFile: "test-results/playwright.json" }],
  ],
  workers: 1,
  use: { baseURL, screenshot: "on", trace: "on" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "pnpm dev",
    url: `${baseURL}/health`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    env: { PORT: String(port) },
  },
});

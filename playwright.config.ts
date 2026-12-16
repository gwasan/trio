import { execSync } from "node:child_process";
import { join } from "node:path";

import { defineConfig, devices } from "@playwright/test";

const port = 8080;
const baseURL = `http://127.0.0.1:${port}`;
const sha = execSync("git rev-parse HEAD", { encoding: "utf8" }).trim();
const appRoot = join(process.cwd(), "template/fixtures/demo");
const secretsFile = join(process.cwd(), "test-results/portal.secret");

export default defineConfig({
  testDir: "./template/fixtures/demo/apps/payments/web/tests",
  testMatch: "*.spec.ts",
  outputDir: `test-results/${sha}`,
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  reporter: [
    ["list"],
    ["./platform/gate/src/fail-on-skip-reporter.ts"],
    ["./template/fixtures/demo/apps/payments/web/tests/browser-evidence.ts"],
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
    env: {
      PORT: String(port),
      TRIO_APP_ROOT: appRoot,
      TRIO_DEV_SECRETS: "1",
      TRIO_SECRETS_FILE: secretsFile,
    },
  },
});

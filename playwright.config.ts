import { join } from "node:path";

import { defineConfig, devices } from "@playwright/test";

const port = 8080;
const baseURL = `http://127.0.0.1:${port}`;
const appRoot = join(process.cwd(), "template/fixtures/demo");
const secretsFile = join(process.cwd(), "test-results/portal.secret");

export default defineConfig({
  testDir: "./template/fixtures/demo/screens/payments/tests",
  testMatch: "*.spec.ts",
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  reporter: [
    ["list"],
    ["./platform/gate/src/fail-on-skip-reporter.ts"],
    ["json", { outputFile: "test-results/playwright.json" }],
  ],
  workers: 1,
  use: { baseURL },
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

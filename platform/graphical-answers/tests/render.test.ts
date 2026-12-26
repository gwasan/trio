import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { chromium } from "playwright";

import { repoRoot } from "../../gate/src/repo-root.ts";
import { start } from "../../portal/src/server.ts";

const root = repoRoot(import.meta.url);

test("graphical answers render, and a state click opens a row", { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-graphical-ui-"));
  const secrets = join(dir, "secrets");
  const config = join(dir, "base.yaml");
  writeFileSync(secrets, "team-payments-password=correct-horse\n", { mode: 0o600 });
  writeFileSync(
    config,
    "ui:\n  graphical_answers: true\n  github_token: env:GITHUB_TOKEN\n  github_repository: gwasan/trio\n",
  );
  const shots = join(root, "test-results/graphical-answers");
  mkdirSync(shots, { recursive: true });
  const server = start(0, {
    root: join(root, "template/fixtures/demo"),
    secretsFile: secrets,
    configFile: config,
    graphicalFixtures: true,
    graphicalModel: "catalog",
    now: "2026-12-16T00:00:00Z",
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${address.port}/team/payments`);
    await page.locator("#password").fill("correct-horse");
    await page.getByRole("button", { name: "Open workspace" }).click();
    await page.locator("#chat-form").waitFor();
    await page.locator("#chat-form button").waitFor({ state: "visible" });
    await page.waitForFunction(() => {
      const button = document.querySelector("#chat-form button");
      return button instanceof HTMLButtonElement && button.disabled === false;
    });

    await ask(page, "show me a list of pull requests merged", "Table");
    const table = page.locator("#chat-log [data-answer='Table']").last();
    await table.getByRole("button", { name: "18" }).waitFor();
    if (await page.locator("#chat-form [data-answer]").count()) throw new Error("graphical answer rendered outside the chat stream");
    const answerBox = await table.boundingBox();
    const formBox = await page.locator("#chat-form").boundingBox();
    if (answerBox === null || formBox === null || answerBox.y >= formBox.y) {
      throw new Error("graphical answer is not inline above the composer");
    }
    if (await page.getByText("No screen in this step.").count()) throw new Error("detached empty screen pane is still rendered");
    await page.locator("[data-answer='Table']").last().screenshot({ path: join(shots, "merged-pull-requests.png") });

    await ask(page, "show me a list of big and small features", "GroupedList");
    await page.locator("[data-answer='GroupedList']").getByRole("heading", { name: "big", exact: true }).waitFor();
    await page.locator("[data-answer='GroupedList']").getByText("An old cancelled fare").waitFor();
    await page.locator("[data-answer='GroupedList']").screenshot({ path: join(shots, "features-grouped.png") });

    await ask(page, "give me a state machine of last week's work", "MermaidDiagram");
    await page.locator("[data-answer='MermaidDiagram'] svg").waitFor();
    await page.locator("[data-answer='MermaidDiagram']").screenshot({ path: join(shots, "state-machine.png") });
    await page.locator("[data-answer='MermaidDiagram']").getByText("escalated", { exact: true }).click();
    const items = page.locator("[data-answer='Table']").last();
    await items.getByRole("button", { name: "payments-week-big" }).waitFor();
    await items.screenshot({ path: join(shots, "state-items.png") });
    await items.getByRole("button", { name: "payments-week-big" }).click();
    const detail = page.locator("[data-answer='Table']").last();
    await detail.getByText("big", { exact: true }).waitFor();
    await detail.screenshot({ path: join(shots, "item-details.png") });

    await ask(page, "how many specs are there", "Stat");
    await page.locator("[data-stat='4']").waitFor();
    await page.locator("[data-answer='Stat']").screenshot({ path: join(shots, "stat-card.png") });
  } finally {
    await browser?.close();
    server.close();
    await once(server, "close");
    rmSync(dir, { recursive: true, force: true });
  }
});

async function ask(page: import("playwright").Page, text: string, intent: string): Promise<void> {
  await page.locator("#message").fill(text);
  await page.locator("#chat-form button").click();
  await page.locator(`[data-answer='${intent}'] h3`).waitFor();
}

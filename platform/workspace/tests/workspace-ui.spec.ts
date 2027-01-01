import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "@playwright/test";

import { openTeamStore } from "../../team-store/src/index.ts";
import { openWorkspaceMemory } from "../../team-store/src/workspace-memory.ts";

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
  await expect(page.locator(".card")).toBeVisible();
  await page.getByLabel("Password").fill(password(team));
  await page.getByRole("button", { name: "Open workspace" }).click();
  await expect(page.getByRole("heading", { name: `${team} workspace` })).toBeVisible();
}

async function openViews(page: import("@playwright/test").Page): Promise<void> {
  const width = page.viewportSize()?.width ?? 1280;
  if (width < 768) {
    const drawer = page.locator("#drawer");
    if (await drawer.isHidden()) await page.getByRole("button", { name: "Open menu" }).click();
    await expect(page.locator("#drawer")).toBeVisible();
  }
}

async function goView(page: import("@playwright/test").Page, name: string): Promise<void> {
  await openViews(page);
  await page.getByRole("button", { name, exact: true }).click();
}

async function openChatActions(page: import("@playwright/test").Page): Promise<void> {
  const overflow = page.locator("#chat-overflow");
  if (await overflow.isHidden()) {
    await page.getByRole("button", { name: "Chat actions" }).filter({ visible: true }).click();
  }
  await expect(overflow).toBeVisible();
}

async function assertNoOverflow(page: import("@playwright/test").Page): Promise<void> {
  const overflow = await page.locator("html").evaluate((root) => {
    const node = root as unknown as { scrollWidth: number; clientWidth: number };
    return { scrollWidth: node.scrollWidth, clientWidth: node.clientWidth };
  });
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);
}

function watchErrors(page: import("@playwright/test").Page): { consoleErrors: string[]; pageErrors: string[] } {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => {
    pageErrors.push(error.message);
  });
  return { consoleErrors, pageErrors };
}

function seedScale(): void {
  const dataDir = join(process.cwd(), "test-results/trio-data");
  mkdirSync(dataDir, { recursive: true });
  let lastError: unknown;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      seedScaleOnce(dataDir);
      return;
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes("locked") && !message.includes("busy")) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Fix: scale seed could not open the team store.");
}

function seedScaleOnce(dataDir: string): void {
  const store = openTeamStore({ team: "payments", dataDir });
  try {
    if (store.pageMessages({ bot: "chief-of-staff", query: "Scale message 89", pageSize: 5 }).total === 0) {
      const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
      for (let index = 0; index < 90; index += 1) {
        store.appendMessage({
          bot: "chief-of-staff",
          role: index % 2 === 0 ? "user" : "assistant",
          text: `Scale message ${index}`,
          blocks: [],
        });
      }
      for (let index = 0; index < 45; index += 1) {
        store.upsertTask({
          id: `scale-task-${index}`,
          title: `Scale task ${index}`,
          status: index === 2 ? "qa-failed" : "in-progress",
          updatedAt: index < 4 ? old : new Date(Date.now() - index * 1000).toISOString(),
        });
      }
      for (let index = 0; index < 23; index += 1) {
        store.upsertTask({
          id: `scale-change-${index}`,
          title: `Scale change ${index}`,
          status: index === 1 ? "qa-failed" : "qa-passed",
          issueUrl: `https://github.com/example/app/issues/${index + 40}`,
          pullUrl: `https://github.com/example/app/pull/${index + 80}`,
          qaVerdict: index === 1 ? "fail" : "pass",
          updatedAt: index < 3 ? old : new Date(Date.now() - index * 1000).toISOString(),
        });
      }
    }
  } finally {
    store.close();
  }
  const memory = openWorkspaceMemory({ dataDir });
  try {
    if (memory.listNodes({ query: "Scale memory 0", pageSize: 5 }).total === 0) {
      const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
      for (let index = 0; index < 54; index += 1) {
        memory.writeFact({
          nodeKey: `decision:scale-${index}`,
          type: "Decision",
          title: `Scale memory ${index}`,
          content: index === 3 ? "Scale memory failed check" : `Scale memory content ${index}`,
          team: "payments",
          sourceRef: `seed:${index}`,
          ...(index < 4 ? { createdAt: old } : {}),
        });
      }
    }
  } finally {
    memory.close();
  }
}

async function dismissCharterIfAsked(page: import("@playwright/test").Page): Promise<void> {
  const last = page.locator("#chat-log [data-message]").last();
  await expect(last).toContainText(/Ask me later|Approve and build|I drafted a short plan|Charter questions can wait/);
  const openLater = last.locator("button.option:not(.selected)").filter({ hasText: "Ask me later" });
  if (await openLater.count()) {
    await openLater.last().click();
    await expect(page.locator("#chat-log [data-message]").last()).toContainText("Charter questions can wait");
  }
  await expect(page.locator("#chat-log [data-message]").last().getByRole("button", { name: /Approve and build/ })).toBeVisible();
}

async function assertComposerInViewport(page: import("@playwright/test").Page): Promise<void> {
  const viewport = page.viewportSize();
  expect(viewport).not.toBeNull();
  const form = await page.locator("#chat-form").boundingBox();
  const send = await page.getByRole("button", { name: "Send", exact: true }).boundingBox();
  expect(form).not.toBeNull();
  expect(send).not.toBeNull();
  expect((form?.y ?? 0) + (form?.height ?? 0)).toBeLessThanOrEqual(viewport?.height ?? 0);
  expect((send?.y ?? 0) + (send?.height ?? 0)).toBeLessThanOrEqual(viewport?.height ?? 0);
}

for (const viewport of [
  { width: 360, height: 800 },
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
]) {
  test(`workspace tabs and pagination fit ${viewport.width}x${viewport.height}`, async ({ page }) => {
    const errors = watchErrors(page);
    await page.setViewportSize(viewport);
    await page.goto("/");
    await assertNoOverflow(page);
    seedScale();
    await signIn(page, "payments");
    await expect(page.locator("#chat-log")).toBeVisible();
    await page.reload();
    await expect(page.getByRole("heading", { name: "payments workspace" })).toBeVisible();
    await expect(page.locator("nav.tabs")).toHaveCount(0);
    await expect(page.getByText("No screen in this step.")).toHaveCount(0);
    await openViews(page);
    await expect(page.getByRole("button", { name: "Chat", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Tasks", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Changes", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Memory & Bots", exact: true })).toBeVisible();
    if (viewport.width < 768) await page.getByRole("button", { name: "Close menu" }).click();
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeVisible();
    await expect(page.getByText("Scale message 89").first()).toBeVisible();
    await assertComposerInViewport(page);
    await assertNoOverflow(page);

    await page.locator("#message").fill("Add a receipt note on the fare");
    const notes = page.locator("#chat-log [data-message].user").filter({ hasText: "Add a receipt note on the fare" });
    const notesBefore = await notes.count();
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(notes).toHaveCount(notesBefore + 1);
    await dismissCharterIfAsked(page);
    await expect(page.getByRole("button", { name: /Approve and build/ }).first()).toBeVisible();
    await expect(page.locator("#chat-form")).toBeVisible();
    await assertComposerInViewport(page);
    await openChatActions(page);
    await expect(page.locator("#chat-toolbar").getByRole("button", { name: "Search chat" })).toBeVisible();
    await expect(page.locator("#chat-toolbar").getByRole("button", { name: "Archive selected" })).toBeVisible();
    await expect(page.locator("#chat-toolbar").getByRole("button", { name: "Purge selected" })).toBeVisible();
    await page.locator("#chat-toolbar").getByRole("button", { name: "Load earlier" }).click();
    await expect(page.locator("#chat-overflow")).toBeHidden();
    await expect(page.locator("#chat-log .bubble").first()).toBeVisible();
    await assertNoOverflow(page);

    await goView(page, "Tasks");
    await expect(page.getByLabel("Search tasks")).toBeVisible();
    await expect(page.locator("#task-pager").getByLabel("Page size")).toBeVisible();
    await expect(page.locator("#task-toolbar").getByLabel("Sort")).toBeVisible();
    await expect(page.locator("#task-toolbar").getByRole("button", { name: "Select failed" })).toBeVisible();
    await expect(page.locator("#task-toolbar").getByRole("button", { name: "Older than 30 days" })).toBeVisible();
    await expect(page.locator("#task-pager")).toContainText("Showing 1-20");
    const firstPage = await page.locator("#task-list [data-task]").evaluateAll((nodes) =>
      nodes.map((node) => (node as unknown as { getAttribute: (name: string) => string | null }).getAttribute("data-task")),
    );
    expect(firstPage.length).toBeGreaterThan(1);
    await page.locator("#task-pager").getByRole("button", { name: "Next" }).click();
    await expect(page).toHaveURL(/tab=tasks/);
    await expect(page).toHaveURL(/page=2/);
    await expect(page.locator("#task-pager")).toContainText("Showing 21-");
    const secondPage = await page.locator("#task-list [data-task]").evaluateAll((nodes) =>
      nodes.map((node) => (node as unknown as { getAttribute: (name: string) => string | null }).getAttribute("data-task")),
    );
    expect(secondPage.length).toBeGreaterThan(0);
    expect(firstPage.some((id) => secondPage.includes(id))).toBe(false);
    await page.locator("#task-toolbar").getByLabel("Search tasks").fill("Scale task 1");
    await page.locator("#task-toolbar").getByLabel("Search tasks").press("Enter");
    await expect(page).toHaveURL(/q=Scale/);
    await page.reload();
    await expect(page.locator("#task-toolbar").getByLabel("Search tasks")).toHaveValue("Scale task 1");
    await openViews(page);
    await expect(page.getByRole("button", { name: "Tasks", exact: true })).toHaveAttribute("aria-selected", "true");
    if (viewport.width < 768) await page.getByRole("button", { name: "Close menu" }).click();
    await assertNoOverflow(page);

    await goView(page, "Changes");
    await expect(page.getByLabel("Search changes")).toBeVisible();
    await expect(page.locator("#change-pager").getByLabel("Page size")).toBeVisible();
    await page.locator("#change-pager").getByRole("button", { name: "Next" }).click();
    await expect(page.locator("#change-pager")).toContainText("Showing");
    await page.getByRole("button", { name: "Flow Graph", exact: true }).click();
    await expect(page.locator("[data-node='customer']")).toBeVisible();
    const canvas = page.locator("#graph-canvas");
    const stageWidth = await page.locator("#graph-stage").evaluate((node) => {
      const stage = node as unknown as { scrollWidth: number; clientWidth: number };
      return { scrollWidth: stage.scrollWidth, clientWidth: stage.clientWidth };
    });
    const canvasBox = await canvas.boundingBox();
    expect(canvasBox).not.toBeNull();
    expect(canvasBox?.width ?? 0).toBeLessThanOrEqual(viewport.width);
    if (viewport.width < 640) {
      expect(stageWidth.scrollWidth).toBeLessThanOrEqual(stageWidth.clientWidth + 1);
    } else {
      await expect(page.getByRole("button", { name: "Zoom in" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Fit to screen" })).toBeVisible();
    }
    await page.locator("[data-node='customer']").click();
    await expect(page.locator("#graph-inspect")).toBeVisible();
    await expect(page.locator("#graph-inspect").getByRole("button", { name: "Edit", exact: true })).toBeVisible();
    await expect(page.locator("#graph-inspect").getByRole("button", { name: "Archive", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Close inspector" }).click();
    await expect(page.locator("#inspector")).toBeHidden();
    await assertNoOverflow(page);

    expect(errors.pageErrors).toEqual([]);
    expect(errors.consoleErrors).toEqual([]);
  });

  test(`workspace archive and purge fit ${viewport.width}x${viewport.height}`, async ({ page }) => {
    const errors = watchErrors(page);
    await page.setViewportSize(viewport);
    await page.goto("/");
    await assertNoOverflow(page);
    seedScale();
    await signIn(page, "payments");
    await expect(page.locator("#chat-log")).toBeVisible();
    await page.reload();
    await expect(page.getByRole("heading", { name: "payments workspace" })).toBeVisible();
    await openViews(page);
    if (viewport.width < 768) await page.getByRole("button", { name: "Close menu" }).click();
    await openChatActions(page);
    await page.locator("#chat-toolbar").getByRole("button", { name: "Load earlier" }).click();
    await expect(page.locator("#chat-log .bubble").first()).toBeVisible();
    const chatPick = page.locator("#chat-log").getByLabel("Select chat item").first();
    await chatPick.check();
    await openChatActions(page);
    await page.locator("#chat-toolbar").getByRole("button", { name: "Archive selected" }).click();
    await openChatActions(page);
    await page.locator("#chat-toolbar").getByRole("button", { name: "Show archived" }).click();
    await openChatActions(page);
    await expect(page.locator("#chat-toolbar").getByRole("button", { name: "Hide archived" })).toBeVisible();
    await expect(page.locator("#chat-log .bubble").first()).toBeVisible();
    await page.locator("#chat-toolbar").getByRole("button", { name: "Hide archived" }).click();
    await assertNoOverflow(page);

    await goView(page, "Tasks");
    await page.locator("#task-toolbar").getByLabel("Search tasks").fill("");
    await page.locator("#task-toolbar").getByLabel("Search tasks").press("Enter");
    await page.locator("#task-toolbar").getByRole("button", { name: "Select failed" }).click();
    await expect(page.locator("#task-list").getByLabel("Select task").nth(0)).toBeVisible();
    const failedTask = page.locator("#task-list [data-task='scale-task-2']");
    if (await failedTask.count()) {
      await expect(failedTask.getByLabel("Select task")).toBeChecked();
    }
    await page.locator("#task-list").getByLabel("Select task").first().check();
    await page.locator("#task-toolbar").getByRole("button", { name: "Archive selected" }).click();
    await page.locator("#task-toolbar").getByRole("button", { name: "Show archived" }).click();
    await expect(page.locator("#task-toolbar").getByRole("button", { name: "Hide archived" })).toBeVisible();
    await expect(page.locator("#task-list [data-task]").first()).toBeVisible();
    page.once("dialog", (dialog) => dialog.accept());
    await page.locator("#task-list").getByLabel("Select task").first().check();
    await page.locator("#task-toolbar").getByRole("button", { name: "Purge selected" }).click();
    await expect(page.locator("#task-toolbar").getByRole("button", { name: "Hide archived" })).toBeVisible();
    await page.locator("#task-toolbar").getByRole("button", { name: "Hide archived" }).click();
    await assertNoOverflow(page);

    await goView(page, "Changes");
    await page.locator("#change-toolbar").getByRole("button", { name: "Show archived" }).click();
    await expect(page.locator("#change-toolbar").getByRole("button", { name: "Hide archived" })).toBeVisible();
    await page.locator("#change-toolbar").getByRole("button", { name: "Hide archived" }).click();
    await assertNoOverflow(page);

    expect(errors.pageErrors).toEqual([]);
    expect(errors.consoleErrors).toEqual([]);
  });

  test(`workspace memory views fit ${viewport.width}x${viewport.height}`, async ({ page }) => {
    const errors = watchErrors(page);
    await page.setViewportSize(viewport);
    await page.goto("/");
    await assertNoOverflow(page);
    seedScale();
    await signIn(page, "payments");
    await expect(page.locator("#chat-log")).toBeVisible();
    await goView(page, "Memory & Bots");
    await expect(page.getByText("Team Roster")).toBeVisible();
    await expect(page.getByText("Connected Workspace Memory")).toBeVisible();
    await expect(page.getByRole("button", { name: "Tree", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Timeline", exact: true }).click();
    await expect(page.locator("[data-memory-view='timeline']")).toBeVisible();
    await page.getByRole("button", { name: "Graph", exact: true }).click();
    await expect(page.locator("[data-memory-view='graph']")).toBeVisible();
    await page.locator("#panel-bots [data-memory-node]").first().click();
    await expect(page.locator("#inspector").getByRole("button", { name: "Edit", exact: true })).toBeVisible();
    await expect(page.locator("#inspector").getByRole("button", { name: "Archive", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Close inspector" }).click();
    await expect(page.locator("#inspector")).toBeHidden();
    await page.getByRole("button", { name: "Tree", exact: true }).click();
    await expect(page.locator("[data-memory-view='tree']")).toBeVisible();
    await expect(page.locator("#panel-bots").getByLabel("Page size")).toBeVisible();
    await page.locator("#panel-bots").getByRole("button", { name: "Next" }).click();
    await expect(page.locator("[data-memory-view='tree']")).toBeVisible();
    await expect(page).toHaveURL(/tab=bots/);
    await page.locator("#panel-bots").getByLabel("Filter by type").selectOption("GlossaryTerm");
    await page.locator("#panel-bots").getByLabel("Filter by team").fill("payments");
    await page.locator("#panel-bots").getByLabel("Filter by team").press("Tab");
    await page.locator("#panel-bots").getByLabel("Sort").selectOption("oldest");
    await expect(page).toHaveURL(/type=GlossaryTerm/);
    await expect(page).toHaveURL(/team=payments/);
    await expect(page).toHaveURL(/sort=oldest/);
    await page.reload();
    await openViews(page);
    await expect(page.getByRole("button", { name: "Memory & Bots", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("#panel-bots").getByLabel("Filter by type")).toHaveValue("GlossaryTerm");
    await expect(page.locator("#panel-bots").getByLabel("Filter by team")).toHaveValue("payments");
    await expect(page.locator("#panel-bots").getByLabel("Sort")).toHaveValue("oldest");
    await assertNoOverflow(page);

    expect(errors.pageErrors).toEqual([]);
    expect(errors.consoleErrors).toEqual([]);
  });
}

test("sign-in card is styled and chat stays first at 390x844", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/team/payments");
  const card = page.locator("form.card");
  await expect(card).toBeVisible();
  const cardBox = await card.boundingBox();
  expect(cardBox?.width ?? 0).toBeLessThanOrEqual(400);
  await expect(page.getByRole("button", { name: "Open workspace" })).toBeVisible();
  const passwordBox = await page.getByLabel("Password").boundingBox();
  expect(passwordBox?.height ?? 0).toBeGreaterThanOrEqual(44);
  await assertNoOverflow(page);
  await signIn(page, "payments");
  await expect(page.locator("nav.tabs")).toHaveCount(0);
  await expect(page.locator(".topbar")).toBeVisible();
  const top = await page.locator(".topbar").boundingBox();
  expect(top?.height ?? 0).toBeLessThanOrEqual(53);
  await expect(page.getByText("No screen in this step.")).toHaveCount(0);
  await expect(page.locator("#chat-toolbar")).toBeHidden();
  const chat = await page.locator("#chat").boundingBox();
  expect((chat?.height ?? 0) / 844).toBeGreaterThan(0.8);
  await page.getByRole("button", { name: "Open menu" }).click();
  await page.getByRole("button", { name: "Tasks", exact: true }).click();
  await expect(page.getByLabel("Search tasks")).toBeVisible();
  await page.getByRole("button", { name: "Open menu" }).click();
  await page.getByRole("button", { name: "Changes", exact: true }).click();
  await expect(page.getByLabel("Search changes")).toBeVisible();
  await page.getByRole("button", { name: "Open menu" }).click();
  await page.getByRole("button", { name: "Memory & Bots", exact: true }).click();
  await expect(page.getByText("Team Roster")).toBeVisible();
  await page.getByRole("button", { name: "Open menu" }).click();
  await page.getByRole("button", { name: "Chat", exact: true }).click();
  await openChatActions(page);
  await expect(page.getByRole("button", { name: "Search chat" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Show archived" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Archive selected" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Purge selected" })).toBeVisible();
  await assertNoOverflow(page);
});

test("ranked option cards stay inline and one-tap on 390x844", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, "payments");
  await page.locator("#message").fill("Add a receipt note on the fare");
  const notes = page.locator("#chat-log [data-message].user").filter({ hasText: "Add a receipt note on the fare" });
  const notesBefore = await notes.count();
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(notes).toHaveCount(notesBefore + 1);
  await dismissCharterIfAsked(page);
  await expect(page.getByRole("button", { name: /Approve and build/ }).first()).toBeVisible();
  const turn = page.locator("#chat-log [data-message]").last();
  const card = turn.locator("[data-card]").first();
  await expect(card).toBeVisible();
  await expect(page.locator("#chat-form [data-card]")).toHaveCount(0);
  await expect(page.locator("#chat-log").locator("[data-card]")).not.toHaveCount(0);
  const first = card.locator("[data-rank='1']");
  await expect(first).toBeVisible();
  await expect(first.locator(".badge-rec")).toHaveText("Recommended");
  await expect(first).toHaveClass(/recommended/);
  const cardBox = await card.boundingBox();
  const logBox = await page.locator("#chat-log").boundingBox();
  const formBox = await page.locator("#chat-form").boundingBox();
  expect(cardBox).not.toBeNull();
  expect(logBox).not.toBeNull();
  expect(formBox).not.toBeNull();
  expect(cardBox?.y ?? 0).toBeGreaterThanOrEqual((logBox?.y ?? 0) - 1);
  expect((cardBox?.y ?? 0) + (cardBox?.height ?? 0)).toBeLessThanOrEqual((formBox?.y ?? 0) + 1);
  await expect(card.getByRole("button", { name: "Send custom" })).toBeVisible();
  const plan = page.locator("#chat-log details.fold").last();
  await expect(plan).toBeVisible();
  await expect(page.locator("#chat-log .card h3").filter({ hasText: "Plan" }).last()).toBeVisible();
  await first.click();
  await expect(page.getByText("Selected: Approve and build").first()).toBeVisible();
  await expect(page.locator("#chat-log [data-card]").filter({ hasText: "Approve and build" }).last().locator("[data-rank='1']")).toHaveClass(/selected/);
  await expect(page.getByText("No screen in this step.")).toHaveCount(0);
  await assertComposerInViewport(page);
  await assertNoOverflow(page);
});

test("desktop shell keeps a sidebar and hides the inspector until inspect", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page, "payments");
  await expect(page.locator("#sidebar")).toBeVisible();
  await expect(page.locator(".topbar")).toBeHidden();
  await expect(page.locator("#inspector")).toBeHidden();
  await expect(page.locator("nav.tabs")).toHaveCount(0);
  const column = await page.locator("#chat").boundingBox();
  expect(column?.width ?? 0).toBeLessThanOrEqual(760);
  await page.getByRole("button", { name: "Screen preview" }).click();
  await expect(page.locator("#inspector")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Payments", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Close inspector" }).click();
  await expect(page.locator("#inspector")).toBeHidden();
  await assertComposerInViewport(page);
  await assertNoOverflow(page);
});

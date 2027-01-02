import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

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
  await page.getByLabel("Password").fill(password(team));
  await page.getByRole("button", { name: "Open workspace" }).click();
  await expect(page.getByRole("heading", { name: `${team} workspace` })).toBeVisible();
}

async function goView(page: import("@playwright/test").Page, name: string): Promise<void> {
  const width = page.viewportSize()?.width ?? 1280;
  if (width < 768) await page.getByRole("button", { name: "Open menu" }).click();
  await page.getByRole("button", { name, exact: true }).click();
}

async function assertNoOverflow(page: import("@playwright/test").Page): Promise<void> {
  const overflow = await page.locator("html").evaluate((root) => {
    const node = root as unknown as { scrollWidth: number; clientWidth: number };
    return { scrollWidth: node.scrollWidth, clientWidth: node.clientWidth };
  });
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);
  const width = page.viewportSize()?.width ?? 0;
  const targets = page.locator(".mermaid-block, .mermaid-block svg, .code-block, .copy-code, .card, .option, .pill, .live-product, .memory-graph, .table-wrap");
  const count = await targets.count();
  const clipped: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const item = targets.nth(index);
    if (!(await item.isVisible())) continue;
    const box = await item.boundingBox();
    if (box === null) continue;
    if (box.x < -1 || box.x + box.width > width + 1) clipped.push(String(index));
  }
  expect(clipped).toEqual([]);
}

function watchErrors(page: import("@playwright/test").Page): { consoleErrors: string[]; pageErrors: string[] } {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const text = message.text();
    if (text.includes("status of 404") || text.includes("status of 401") || text.includes("status of 500")) return;
    consoleErrors.push(text);
  });
  page.on("pageerror", (error) => {
    pageErrors.push(error.message);
  });
  return { consoleErrors, pageErrors };
}

async function reveal(page: import("@playwright/test").Page, name: string): Promise<void> {
  const heading = page.getByRole("heading", { name, exact: true });
  await heading.scrollIntoViewIfNeeded();
  await heading.evaluate((node) => {
    const target = node as unknown as {
      scrollIntoView: (opts: { block: string; inline: string }) => void;
      closest: (selector: string) => { scrollTop: number; getBoundingClientRect: () => { top: number } } | null;
      ownerDocument: {
        scrollingElement: { scrollTop: number; getBoundingClientRect: () => { top: number } } | null;
        defaultView: { innerWidth: number } | null;
      };
      getBoundingClientRect: () => { top: number };
    };
    target.scrollIntoView({ block: "start", inline: "nearest" });
    const stage = target.closest(".stage") || target.ownerDocument.scrollingElement;
    if (!stage) return;
    const stageTop = stage === target.ownerDocument.scrollingElement ? 0 : stage.getBoundingClientRect().top;
    const rect = target.getBoundingClientRect();
    const width = target.ownerDocument.defaultView?.innerWidth ?? 1280;
    stage.scrollTop += rect.top - stageTop - (width < 768 ? 60 : 12);
  });
  const box = await heading.boundingBox();
  expect(box).not.toBeNull();
  expect(box?.y ?? 999).toBeLessThan(180);
}

async function shot(page: import("@playwright/test").Page, name: string, testInfo: import("@playwright/test").TestInfo): Promise<void> {
  const configured = (process.env.TRIO_SCREENSHOT_DIR ?? "").trim();
  const path = configured === "" ? testInfo.outputPath(`audit2-${name}.png`) : join(configured, `audit2-${name}.png`);
  mkdirSync(dirname(path), { recursive: true });
  await page.screenshot({ path, fullPage: false });
}

async function assertNoLeakedHidden(page: import("@playwright/test").Page): Promise<void> {
  const hidden = page.locator("[hidden]");
  const count = await hidden.count();
  for (let index = 0; index < count; index += 1) {
    await expect(hidden.nth(index)).toBeHidden();
  }
}

function seedSurfaces(): void {
  const dataDir = join(process.cwd(), "test-results/trio-data");
  mkdirSync(dataDir, { recursive: true });
  let lastError: unknown;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      seedSurfacesOnce(dataDir);
      return;
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes("locked") && !message.includes("busy")) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Fix: surface seed could not open the team store.");
}

function seedSurfacesOnce(dataDir: string): void {
  const store = openTeamStore({ team: "payments", dataDir });
  try {
    if (store.pageMessages({ bot: "chief-of-staff", query: "Issue 204 diagram", pageSize: 5 }).total === 0) {
      store.appendMessage({
        bot: "chief-of-staff",
        role: "assistant",
        text: [
          "Issue 204 diagram",
          "",
          "```mermaid",
          "flowchart LR",
          '  Customer["Customer"] --> App["Receipt note"]',
          '  App --> Health["GET /health"]',
          "```",
          "",
          "```ts",
          "export const fare = 12;",
          "```",
          "",
          "| Step | Owner |",
          "| --- | --- |",
          "| Plan | Chief of Staff |",
        ].join("\n"),
        blocks: [
          {
            kind: "plan",
            payload: {
              humanGoal: "Add a receipt note on the fare.",
              engineeringBrief: "Show the note on the payments screen.",
              criteria: ["Receipt note is visible", "GET /health returns 200"],
              files: ["src/receipt.ts", "src/receipt.test.ts"],
            },
          },
          {
            kind: "completion",
            payload: {
              qaVerdict: "pass",
              issueUrl: "https://github.com/example/app/issues/204",
              pullUrl: "https://github.com/example/app/pull/204",
              files: ["src/receipt.ts", "src/receipt.test.ts"],
            },
          },
          {
            kind: "qa-evidence",
            payload: {
              verdict: "pass",
              evidence: [{ assertion: "health returns 200", status: "pass" }],
            },
          },
          {
            kind: "option-card",
            payload: {
              id: "issue-204-plan",
              title: "Choose a next step",
              prompt: "Pick the recommended option, or another ranked choice.",
              mode: "single",
              skippable: true,
              openEnded: true,
              purpose: "plan",
              options: [
                { id: "approve-build", label: "Approve and build", detail: "Ship the receipt note.", rank: 1, recommended: true },
                { id: "hold", label: "Hold for now", detail: "Keep chatting.", rank: 2, recommended: false },
              ],
            },
          },
        ],
      });
    }
    if (store.pageMessages({ bot: "chief-of-staff", query: "Issue 204 merge", pageSize: 5 }).total === 0) {
      store.appendMessage({
        bot: "chief-of-staff",
        role: "assistant",
        text: "Issue 204 merge",
        blocks: [
          {
            kind: "qa-evidence",
            payload: {
              verdict: "pass",
              evidence: [
                { assertion: "health returns 200", status: "pass" },
                { assertion: "receipt note is visible", status: "pass" },
              ],
            },
          },
          {
            kind: "option-card",
            payload: {
              id: "issue-204-deploy",
              title: "Quality Assurance passed",
              prompt: "Merge and deploy this change, or hold it.",
              mode: "single",
              skippable: true,
              openEnded: false,
              purpose: "deploy",
              options: [
                { id: "merge-deploy", label: "Merge and deploy", detail: "QA evidence is recorded.", rank: 1, recommended: true },
                { id: "hold-release", label: "Hold release", detail: "Keep the pull request open.", rank: 2, recommended: false },
              ],
            },
          },
        ],
      });
    }
    if (store.listHandoffs().every((item) => item.id !== "issue-204-handoff")) {
      store.recordHandoff({
        id: "issue-204-handoff",
        issueUrl: "https://github.com/example/app/issues/205",
        sourceTeam: "payments",
        targetTeam: "orders",
        status: "open",
        summary: "Share the receipt note contract.",
      });
    }
    if (store.listApprovals().every((item) => item.id !== "issue-204-approval")) {
      store.recordApproval({
        id: "issue-204-approval",
        cardId: "issue-204-plan",
        optionIds: ["approve-build"],
        actor: "owner",
      });
    }
    if (store.listTasks().every((task) => task.id !== "issue-204-task")) {
      store.upsertTask({
        id: "issue-204-task",
        title: "Receipt note delivery",
        status: "qa-passed",
        issueUrl: "https://github.com/example/app/issues/204",
        pullUrl: "https://github.com/example/app/pull/204",
        qaVerdict: "pass",
        qaEvidence: JSON.stringify([{ assertion: "health returns 200", status: "pass" }]),
      });
    }
  } finally {
    store.close();
  }
  const memory = openWorkspaceMemory({ dataDir });
  try {
    if (memory.listNodes({ query: "Issue 204 decision", pageSize: 5 }).total === 0) {
      const decision = memory.writeFact({
        nodeKey: "decision:issue-204",
        type: "Decision",
        title: "Issue 204 decision",
        content: "Show diagrams and the memory graph.",
        team: "payments",
        sourceRef: "issue-204",
      });
      const charter = memory.listNodes({ type: "ProductCharter", status: "active", pageSize: 5 }).items[0];
      if (charter !== undefined) {
        memory.addEdge({ fromId: charter.id, toId: decision.node.id, relation: "constrains" });
      }
    }
  } finally {
    memory.close();
  }
}

for (const viewport of [
  { width: 390, height: 844, tag: "mobile" },
  { width: 1280, height: 800, tag: "desktop" },
]) {
  test(`every portal surface is crisp at ${viewport.width}x${viewport.height}`, async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    const errors = watchErrors(page);
    await page.setViewportSize({ width: viewport.width, height: viewport.height });

    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Teams" })).toBeVisible();
    await expect(page.locator(".team-mark").first()).toBeVisible();
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-home`, testInfo);

    await page.goto("/missing-workspace");
    await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-not-found`, testInfo);

    await page.goto("/team/payments");
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
    await expect(page.getByLabel("Team")).toBeVisible();
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-signin`, testInfo);

    await page.getByLabel("Password").fill("wrong-password");
    await page.getByRole("button", { name: "Open workspace" }).click();
    await expect(page.getByRole("alert")).toContainText("did not match");
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-signin-error`, testInfo);

    let delayedWorkspace = false;
    await page.route("**/team/payments/workspace?*", async (route) => {
      if (!delayedWorkspace) {
        delayedWorkspace = true;
        await new Promise((resolve) => setTimeout(resolve, 900));
      }
      await route.fallback();
    });
    seedSurfaces();
    await page.goto("/team/payments");
    await page.getByLabel("Password").fill(password("payments"));
    await page.getByRole("button", { name: "Open workspace" }).click();
    await expect(page.getByRole("heading", { name: "Loading workspace" })).toBeVisible();
    await expect(page.locator("#message")).toBeDisabled();
    await expect(page.locator(".composer .send")).toBeDisabled();
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-loading`, testInfo);
    await expect(page.locator("#bot-switcher button").first()).toBeVisible();
    await expect(page.locator("#bot-switcher .monogram").first()).toBeVisible();
    await page.unroute("**/team/payments/workspace?*");
    await page.reload();
    await expect(page.getByRole("heading", { name: "payments workspace" })).toBeVisible();
    await expect(page.locator("#chat-log")).toBeVisible();
    await expect(page.locator(".monogram").first()).toBeVisible();
    await expect(page.locator(".bubble .pick")).toHaveCount(await page.locator("#chat-log .bubble").count());
    await expect(page.locator(".bubble .pick-label").first()).toHaveText("Select");
    const emptySquares = await page.locator("body").evaluate((node) => (node.textContent || "").includes("☐"));
    expect(emptySquares).toBe(false);
    const checkboxLook = (await page.evaluate("getComputedStyle(document.querySelector(\"#chat-log input[type='checkbox']\")).appearance")) as string;
    expect(checkboxLook).toBe("none");
    await expect(page.getByRole("button", { name: "Chief of Staff" })).toBeVisible();
    await expect(page.locator(".mermaid-block svg").first()).toBeVisible({ timeout: 20_000 });
    const chatBox = await page.locator("#chat-log").boundingBox();
    const composerBox = await page.locator(".composer").boundingBox();
    expect(chatBox).not.toBeNull();
    expect(composerBox).not.toBeNull();
    expect((chatBox?.y ?? 0) + (chatBox?.height ?? 0)).toBeLessThanOrEqual((composerBox?.y ?? 0) - 8);
    const chatHeadBox = await page.locator(".chat-head").boundingBox();
    expect(chatHeadBox).not.toBeNull();
    expect(chatBox?.y ?? 0).toBeGreaterThanOrEqual((chatHeadBox?.y ?? 0) + (chatHeadBox?.height ?? 0) - 1);
    const lastBubble = page.locator("#chat-log .bubble").last();
    await expect(lastBubble).toBeVisible();
    await expect.poll(async () => {
      const box = (await page.evaluate(`(() => {
        const bubbles = document.querySelectorAll("#chat-log .bubble");
        const bubble = bubbles[bubbles.length - 1];
        if (!bubble) return null;
        const rect = bubble.getBoundingClientRect();
        if (rect.width < 1 || rect.height < 1) return null;
        return { y: rect.y, height: rect.height };
      })()`)) as { y: number; height: number } | null;
      return box;
    }).not.toBeNull();
    const lastBubbleBox = (await page.evaluate(`(() => {
      const bubbles = document.querySelectorAll("#chat-log .bubble");
      const bubble = bubbles[bubbles.length - 1];
      if (!bubble) return null;
      const rect = bubble.getBoundingClientRect();
      return { y: rect.y, height: rect.height };
    })()`)) as { y: number; height: number } | null;
    expect(lastBubbleBox).not.toBeNull();
    expect(lastBubbleBox?.y ?? 999).toBeLessThan((chatBox?.y ?? 0) + 28);
    const bubbleCount = await page.locator("#chat-log .bubble").count();
    if (bubbleCount > 1) {
      const previousBubble = await page.locator("#chat-log .bubble").nth(bubbleCount - 2).boundingBox();
      if (previousBubble && chatBox) {
        const sliced = previousBubble.y < chatBox.y && previousBubble.y + previousBubble.height > chatBox.y + 4;
        expect(sliced).toBe(false);
      }
    }
    await expect(page.getByRole("button", { name: "Compliance & Site Reliability" })).toBeVisible();
    const clipped = await page.locator("#bot-switcher button").evaluateAll((nodes) =>
      nodes.filter((node) => {
        const item = node as unknown as { scrollWidth: number; clientWidth: number };
        return item.scrollWidth > item.clientWidth + 1;
      }).length,
    );
    expect(clipped).toBe(0);
    await assertNoOverflow(page);
    await assertNoLeakedHidden(page);
    await shot(page, `${viewport.tag}-chat`, testInfo);

    if (viewport.width < 768) {
      await page.getByRole("button", { name: "Open menu" }).click();
      await expect(page.locator("#drawer")).toBeVisible();
      await expect(page.getByLabel("Switch team").last()).toBeVisible();
      const drawerPad = (await page.evaluate(`(() => {
        const style = getComputedStyle(document.querySelector("#drawer"));
        return { top: Number.parseFloat(style.paddingTop), left: Number.parseFloat(style.paddingLeft) };
      })()`)) as { top: number; left: number };
      expect(drawerPad.top).toBeGreaterThanOrEqual(16);
      expect(drawerPad.left).toBeGreaterThanOrEqual(16);
      await assertNoOverflow(page);
      await shot(page, `${viewport.tag}-drawer`, testInfo);
      await page.getByRole("button", { name: "Close menu" }).click();
    } else {
      await expect(page.locator("#sidebar")).toBeVisible();
      await expect(page.locator("#team-switch")).toBeVisible();
      await shot(page, `${viewport.tag}-sidebar`, testInfo);
    }

    await page.getByRole("button", { name: "Chat actions" }).filter({ visible: true }).click();
    await expect(page.locator("#chat-overflow")).toBeVisible();
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-chat-actions`, testInfo);
    await page.keyboard.press("Escape");

    await page.reload();
    await page.getByText("Issue 204 diagram").scrollIntoViewIfNeeded();
    await expect(page.getByText("Issue 204 diagram")).toBeVisible();
    await expect(page.locator(".message-card").filter({ hasText: "Issue 204 diagram" })).toBeVisible();
    const diagram = page.locator(".mermaid-block svg").first();
    await expect(diagram).toBeVisible({ timeout: 20_000 });
    await expect(diagram.locator("g, rect, path, text").first()).toBeVisible();
    const chatText = await page.locator("#chat-log").innerText();
    expect(chatText.includes("``")).toBe(false);
    await page.locator(".code-block pre code").first().scrollIntoViewIfNeeded();
    await expect(page.locator(".code-block pre code")).toContainText("export const fare = 12;");
    await expect(page.locator(".code-lang").first()).toHaveText("TypeScript");
    await expect(page.locator(".copy-code").first()).toBeVisible();
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.locator(".copy-code").first().click();
    await expect(page.locator(".copy-code").first()).toHaveText("Copied");
    expect(await page.locator(".mermaid-block").first().innerText()).toContain("GET /health");
    await page.locator(".table-wrap table").scrollIntoViewIfNeeded();
    await expect(page.locator(".table-wrap table")).toBeVisible();
    await page.getByRole("heading", { name: "Plan" }).scrollIntoViewIfNeeded();
    await expect(page.getByRole("heading", { name: "Plan" })).toBeVisible();
    await expect(page.getByText("Add a receipt note on the fare.")).toBeVisible();
    await expect(page.getByText("Receipt note is visible", { exact: true })).toBeVisible();
    await expect(page.getByText("src/receipt.ts").first()).toBeVisible();
    await page.getByRole("heading", { name: "Shipped" }).scrollIntoViewIfNeeded();
    await expect(page.getByRole("heading", { name: "Shipped" })).toBeVisible();
    await page.getByText("Merge and deploy", { exact: true }).scrollIntoViewIfNeeded();
    await expect(page.getByText("Merge and deploy", { exact: true })).toBeVisible();
    const codeBox = await page.locator(".code-block").first().boundingBox();
    const mermaidBox = await page.locator(".mermaid-block").first().boundingBox();
    expect(codeBox).not.toBeNull();
    expect(mermaidBox).not.toBeNull();
    expect(Math.abs((codeBox?.width ?? 0) - (mermaidBox?.width ?? 0))).toBeLessThan(8);
    await page.getByRole("heading", { name: "QA evidence" }).first().scrollIntoViewIfNeeded();
    await expect(page.getByRole("heading", { name: "QA evidence" }).first()).toBeVisible();
    await expect(page.locator(".qa-card").getByText("health returns 200", { exact: true }).first()).toBeVisible();
    await expect(page.locator(".qa-card .pill").first()).toBeVisible();
    await page.getByText("Pick the recommended option, or another ranked choice.").scrollIntoViewIfNeeded();
    await expect(page.getByText("Pick the recommended option, or another ranked choice.")).toBeVisible();
    const rawLogs = page.locator("details.raw-logs").first();
    await rawLogs.scrollIntoViewIfNeeded();
    await expect(rawLogs).toBeVisible();
    expect(await rawLogs.evaluate((node) => (node as unknown as { open: boolean }).open)).toBe(false);
    await page.locator("[data-card]").filter({ hasText: "Approve and build" }).scrollIntoViewIfNeeded();
    await expect(page.locator("[data-card]").filter({ hasText: "Approve and build" })).toBeVisible();
    const card = page.locator("[data-card]").filter({ hasText: "Approve and build" });
    const cardBox = await card.boundingBox();
    const logBox = await page.locator("#chat-log").boundingBox();
    expect(cardBox).not.toBeNull();
    expect(logBox).not.toBeNull();
    if (viewport.width < 768) {
      expect(cardBox?.width ?? 0).toBeGreaterThan((logBox?.width ?? 0) * 0.9);
    }
    await page.locator(".mermaid-block").first().scrollIntoViewIfNeeded();
    await expect(diagram).toBeVisible();
    const diagramBox = await diagram.boundingBox();
    expect(diagramBox).not.toBeNull();
    expect((diagramBox?.x ?? 0) + (diagramBox?.width ?? 0)).toBeLessThanOrEqual(viewport.width + 1);
    await page.locator(".copy-code").first().scrollIntoViewIfNeeded();
    await expect(page.locator(".copy-code").first()).toBeVisible();
    const copyBox = await page.locator(".copy-code").first().boundingBox();
    expect(copyBox).not.toBeNull();
    expect((copyBox?.x ?? 0) + (copyBox?.width ?? 0)).toBeLessThanOrEqual(viewport.width + 1);
    await page.locator(".mermaid-block").first().scrollIntoViewIfNeeded();
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-chat-diagram`, testInfo);

    await page.getByRole("heading", { name: "Plan" }).evaluate((node) => node.scrollIntoView({ block: "start" }));
    const planCard = page.locator(".plan-card").first();
    const planBox = await planCard.boundingBox();
    const planComposer = await page.locator(".composer").boundingBox();
    const planLog = await page.locator("#chat-log").boundingBox();
    expect(planBox).not.toBeNull();
    expect(planComposer).not.toBeNull();
    expect(planLog).not.toBeNull();
    expect((planBox?.y ?? 0) + (planBox?.height ?? 0)).toBeLessThanOrEqual((planComposer?.y ?? 0) - 6);
    expect((planLog?.y ?? 0) + (planLog?.height ?? 0)).toBeLessThanOrEqual((planComposer?.y ?? 0) - 8);
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-chat-plan`, testInfo);
    await page.getByRole("heading", { name: "Shipped" }).evaluate((node) => node.scrollIntoView({ block: "start" }));
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-chat-shipped`, testInfo);
    await page.getByText("Merge and deploy", { exact: true }).evaluate((node) => node.scrollIntoView({ block: "center" }));
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-chat-merge`, testInfo);

    const rawLogsOpen = page.locator("details.raw-logs").first();
    await rawLogsOpen.scrollIntoViewIfNeeded();
    await rawLogsOpen.locator("summary").click();
    expect(await rawLogsOpen.evaluate((node) => (node as unknown as { open: boolean }).open)).toBe(true);
    await page.locator(".qa-card").first().evaluate((node) => node.scrollIntoView({ block: "start", inline: "nearest" }));
    const rawHead = await page.locator(".chat-head").boundingBox();
    const rawLog = await page.locator("#chat-log").boundingBox();
    expect(rawHead).not.toBeNull();
    expect(rawLog).not.toBeNull();
    expect(rawLog?.y ?? 0).toBeGreaterThanOrEqual((rawHead?.y ?? 0) + (rawHead?.height ?? 0) - 1);
    await expect(page.getByText("Approve and build", { exact: true })).toBeVisible();
    const qaBox = await page.locator(".qa-card").first().boundingBox();
    expect(qaBox).not.toBeNull();
    expect(qaBox?.y ?? 0).toBeGreaterThanOrEqual((rawHead?.y ?? 0) + (rawHead?.height ?? 0) - 2);
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-chat-raw-logs`, testInfo);
    await rawLogsOpen.locator("summary").click();

    await page.getByRole("heading", { name: "QA evidence" }).first().click();
    await expect(page.locator("#inspector")).toBeVisible();
    await expect(page.locator("#inspector-body h3")).toHaveCount(0);
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-inspector`, testInfo);
    await page.getByRole("button", { name: "Close inspector" }).click();

    await goView(page, "Tasks");
    await expect(page.getByLabel("Search tasks")).toBeVisible();
    await expect(page.locator("#task-list").getByText("Receipt note delivery")).toBeVisible();
    await expect(page.locator("#task-list")).toContainText("QA passed");
    await expect(page.locator("#task-list").getByText("health returns 200", { exact: true })).toBeVisible();
    expect(await page.locator("#task-list").innerText()).not.toContain("qa-passed");
    const taskLogs = page.locator("#task-list details.fold").first();
    if (await taskLogs.count()) {
      expect(await taskLogs.evaluate((node) => (node as unknown as { open: boolean }).open)).toBe(false);
    }
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-tasks`, testInfo);
    await page.locator("#task-list").getByText("Receipt note delivery").click();
    await expect(page.locator("#inspector")).toBeVisible();
    const inspectPill = page.locator("#inspector .pill").first();
    await expect(inspectPill).toBeVisible();
    const pillBox = await inspectPill.boundingBox();
    const inspectorBox = await page.locator("#inspector").boundingBox();
    expect(pillBox).not.toBeNull();
    expect(inspectorBox).not.toBeNull();
    expect(pillBox?.width ?? 0).toBeLessThan((inspectorBox?.width ?? 0) * 0.7);
    await shot(page, `${viewport.tag}-task-inspect`, testInfo);
    await page.getByRole("button", { name: "Close inspector" }).click();

    await goView(page, "Changes");
    await expect(page.getByLabel("Search changes")).toBeVisible();
    await expect(page.locator("#change-toolbar").getByRole("button", { name: "Flow Graph", exact: true })).toBeVisible();
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-changes`, testInfo);
    await page.getByRole("button", { name: "Flow Graph", exact: true }).click();
    await expect(page.locator("[data-node='customer']")).toBeVisible();
    await expect(page.locator("#change-list")).toBeHidden();
    await expect(page.locator("#change-pager")).toBeHidden();
    await expect(page.locator("#graph-stage svg.edges")).toBeVisible();
    expect(await page.locator("#graph-stage").innerText()).not.toContain("http:/");
    await expect(page.locator("#graph-stage")).toContainText("Payments → Orders");
    await page.locator(".graph-toolbar").evaluate((node) => node.scrollIntoView({ block: "start", inline: "nearest" }));
    await expect(page.getByRole("button", { name: "Flow Graph", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Expand all", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Collapse all", exact: true })).toBeVisible();
    const toolbarBox = await page.locator(".graph-toolbar").boundingBox();
    expect(toolbarBox).not.toBeNull();
    expect(toolbarBox?.y ?? 0).toBeGreaterThan(viewport.width < 768 ? 48 : -1);
    await assertNoOverflow(page);
    if (viewport.width >= 768) {
      await expect.poll(async () => {
        const canvasBox = await page.locator("#graph-canvas").boundingBox();
        if (canvasBox === null) return false;
        const nodes = page.locator("#graph-stage [data-node]");
        const count = await nodes.count();
        if (count === 0) return false;
        for (let index = 0; index < count; index += 1) {
          const box = await nodes.nth(index).boundingBox();
          if (box === null) return false;
          if (box.x < canvasBox.x - 2 || box.x + box.width > canvasBox.x + canvasBox.width + 2) return false;
        }
        return true;
      }).toBe(true);
    }
    await shot(page, `${viewport.tag}-flow-graph`, testInfo);
    await page.locator("[data-node='customer']").click();
    await expect(page.locator("#inspector")).toBeVisible();
    await expect(page.locator("#graph-stage")).toContainText("Home page");
    await expect(page.locator("#graph-stage")).toContainText("Health check");
    if (viewport.width >= 768) {
      await expect.poll(async () => {
        const canvasBox = await page.locator("#graph-canvas").boundingBox();
        if (canvasBox === null) return false;
        for (const id of ["customer", "app", "page", "health"]) {
          const box = await page.locator(`[data-node='${id}']`).boundingBox();
          if (box === null) return false;
          if (box.x < canvasBox.x - 2 || box.x + box.width > canvasBox.x + canvasBox.width + 2) return false;
        }
        return true;
      }).toBe(true);
    }
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-flow-inspect`, testInfo);
    await page.getByRole("button", { name: "Close inspector" }).click();

    await goView(page, "Memory & Bots");
    await expect(page.getByText("Team Roster")).toBeVisible();
    await expect(page.getByText("Connected Workspace Memory")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Spend and usage" })).toBeVisible();
    await reveal(page, "Settings");
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-settings`, testInfo);
    await expect(page.getByRole("heading", { name: "Connectors" })).toBeVisible();
    await expect(page.getByText("Preview appears after the first deploy")).toBeVisible();
    expect(await page.locator("#panel-bots").innerText()).not.toContain("Preview not connected");
    expect(await page.locator("#panel-bots").innerText()).not.toContain("No preview URL");
    await reveal(page, "Connectors");
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-connectors`, testInfo);
    await expect(page.locator(".agent-card").first()).toBeVisible();
    await expect(page.locator(".agent-card").getByText("Skills").first()).toBeVisible();
    await reveal(page, "Agents");
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-agents`, testInfo);
    await expect(page.getByRole("heading", { name: "Skills" })).toBeVisible();
    await expect(page.locator(".skill-card").first()).toBeVisible();
    await reveal(page, "Skills");
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-skills`, testInfo);
    await expect(page.getByRole("heading", { name: "Activity", exact: true })).toBeVisible();
    await expect(page.locator(".activity-card").getByText("Share the receipt note contract.")).toBeVisible();
    await expect(page.locator(".activity-card .pill").first()).toBeVisible();
    await expect(page.locator(".activity-card")).not.toContainText("approve-build");
    expect(await page.locator(".activity-card").innerText()).not.toContain("contract. · Open");
    await reveal(page, "Activity");
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-activity`, testInfo);

    await page.getByRole("button", { name: "Timeline", exact: true }).click();
    await expect(page.locator("[data-memory-view='timeline']")).toBeVisible();
    await page.getByText("Connected Workspace Memory", { exact: true }).evaluate((node) => node.scrollIntoView({ block: "start" }));
    await expect(page.locator("[data-memory-view='timeline'] .memory-node").first()).toBeVisible();
    expect(await page.locator("[data-memory-view='timeline']").innerText()).not.toContain("Package @");
    expect(await page.locator("[data-memory-view='timeline']").innerText()).not.toContain("Select failed");
    expect(await page.locator("[data-memory-view='timeline']").innerText()).not.toContain('"method"');
    expect(await page.locator("[data-memory-view='timeline']").innerText()).toContain("GET /v1/payments");
    const packageCard = page.locator("[data-memory-view='timeline'] .memory-node").filter({ hasText: "@trio/" }).first();
    await expect(packageCard).toContainText("Package ·");
    await expect(packageCard).not.toContainText("Repository ·");
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-memory-timeline`, testInfo);

    await page.getByRole("button", { name: "Graph", exact: true }).click();
    await expect(page.locator("[data-memory-view='graph']")).toBeVisible();
    const graph = page.locator(".memory-graph svg.memory-svg");
    await expect(graph).toBeVisible();
    await expect(graph.locator("[data-memory-node]").first()).toBeVisible();
    await expect(graph.locator("rect").first()).toBeVisible();
    const edgeCount = await graph.locator("[data-memory-edge]").count();
    expect(edgeCount).toBeGreaterThan(5);
    await expect(graph.getByText("GET /health").first()).toBeVisible();
    await expect(graph.locator("[data-memory-node][aria-label='Orders']")).toBeVisible();
    await expect(graph.locator("[data-memory-node][aria-label='Payments']")).toBeVisible();
    if (viewport.width >= 768) {
      const paymentsVisible = await graph.locator("[data-memory-node][aria-label='Payments']").boundingBox();
      expect(paymentsVisible).not.toBeNull();
      expect((paymentsVisible?.y ?? 999) + (paymentsVisible?.height ?? 0)).toBeLessThanOrEqual(viewport.height + 1);
    }
    await expect(graph.locator("[data-memory-node]")).toHaveCount(await graph.locator("[data-memory-node]").count());
    expect(await graph.locator("[data-memory-node]").count()).toBeGreaterThan(8);
    const svgBox = await graph.boundingBox();
    expect(svgBox).not.toBeNull();
    for (let index = 0; index < edgeCount; index += 1) {
      const edgeBox = await graph.locator("[data-memory-edge]").nth(index).boundingBox();
      if (edgeBox === null || svgBox === null) continue;
      expect(edgeBox.x).toBeGreaterThanOrEqual(svgBox.x - 2);
      expect(edgeBox.x + edgeBox.width).toBeLessThanOrEqual(svgBox.x + svgBox.width + 2);
    }
    const clippedTitles = await graph.locator(".memory-title").evaluateAll((nodes) =>
      nodes.filter((node) => {
        const text = (node.textContent || "").trim();
        const label = node.parentElement?.getAttribute("aria-label") || "";
        return label !== "" && text.replaceAll(" ", "") !== label.replaceAll(" ", "");
      }).length,
    );
    expect(clippedTitles).toBe(0);
    const overflowingTitles = await graph.locator(".memory-gnode").evaluateAll((nodes) =>
      nodes.filter((node) => {
        const rect = node.querySelector("rect");
        const title = node.querySelector(".memory-title");
        if (!rect || !title) return true;
        const box = rect.getBoundingClientRect();
        const text = title.getBoundingClientRect();
        return text.right > box.right - 4 || text.bottom > box.bottom - 2 || text.left < box.left + 4;
      }).length,
    );
    expect(overflowingTitles).toBe(0);
    await page.locator("[data-memory-view='graph'] .kind-pills").evaluate((node) => node.scrollIntoView({ block: "start" }));
    await expect(page.getByRole("button", { name: "Zoom in" })).toBeVisible();
    await expect(graph.locator("[data-memory-node]").first()).toBeVisible();
    const firstNode = await graph.locator("[data-memory-node]").first().boundingBox();
    expect(firstNode).not.toBeNull();
    expect(firstNode?.y ?? -1).toBeGreaterThanOrEqual(0);
    if (viewport.width < 768) {
      const accountsBox = await graph.locator("[data-memory-node][aria-label='Accounts']").boundingBox();
      const catalogBox = await graph.locator("[data-memory-node][aria-label='Catalog']").boundingBox();
      const paymentsNode = await graph.locator("[data-memory-node][aria-label='Payments']").boundingBox();
      const accountsRepo = await graph.locator("[data-memory-node][aria-label='accounts repository']").boundingBox();
      const paymentsRepo = await graph.locator("[data-memory-node][aria-label='payments repository']").boundingBox();
      expect(accountsBox).not.toBeNull();
      expect(catalogBox).not.toBeNull();
      expect(paymentsNode).not.toBeNull();
      expect(accountsRepo).not.toBeNull();
      expect(paymentsRepo).not.toBeNull();
      expect(accountsRepo?.x ?? 0).toBeGreaterThan((accountsBox?.x ?? 0) + 24);
      expect(paymentsRepo?.x ?? 0).toBeGreaterThan((paymentsNode?.x ?? 0) + 24);
      expect(Math.abs(((accountsRepo?.y ?? 0) + (accountsRepo?.height ?? 0) / 2) - ((accountsBox?.y ?? 0) + (accountsBox?.height ?? 0) / 2))).toBeLessThan((accountsBox?.height ?? 0) + 12);
      expect(Math.abs(((paymentsRepo?.y ?? 0) + (paymentsRepo?.height ?? 0) / 2) - ((paymentsNode?.y ?? 0) + (paymentsNode?.height ?? 0) / 2))).toBeLessThan((paymentsNode?.height ?? 0) + 12);
      expect(catalogBox?.y ?? 0).toBeGreaterThan((accountsBox?.y ?? 0) + (accountsBox?.height ?? 0) + 8);
      expect((paymentsNode?.y ?? 999) + (paymentsNode?.height ?? 0)).toBeLessThanOrEqual(viewport.height + 1);
    } else {
      const paymentsNode = await graph.locator("[data-memory-node][aria-label='Payments']").boundingBox();
      const paymentsApi = graph.locator("[data-memory-node]").filter({ hasText: "GET /v1/payments" }).first();
      const paymentsApiBox = await paymentsApi.boundingBox();
      expect(paymentsNode).not.toBeNull();
      expect(paymentsApiBox).not.toBeNull();
      expect(Math.abs(((paymentsApiBox?.y ?? 0) + (paymentsApiBox?.height ?? 0) / 2) - ((paymentsNode?.y ?? 0) + (paymentsNode?.height ?? 0) / 2))).toBeLessThan(160);
    }
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-memory-graph`, testInfo);
    await graph.locator("[data-memory-node][aria-label='Payments']").click();
    await expect(page.locator("#inspector")).toBeVisible();
    await expect(page.locator(".memory-inspect")).toBeVisible();
    await expect(page.locator(".memory-inspect")).toContainText("Kind:");
    await expect(page.locator(".memory-inspect")).toContainText("Team:");
    await expect(page.locator(".memory-inspect")).toContainText("Connected:");
    expect(await page.locator(".memory-inspect").innerText()).not.toMatch(/\bunset\b/i);
    expect(await page.locator(".memory-inspect").innerText()).not.toContain("No connected nodes");
    if (viewport.width >= 768) {
      const boxes = await page.locator("body").evaluate((body) => {
        const root = body as unknown as {
          querySelector: (selector: string) => {
            querySelector: (selector: string) => { getBoundingClientRect: () => { x: number; width: number } } | null;
          } | null;
        };
        const svg = root.querySelector(".memory-graph svg.memory-svg");
        const payments = svg ? svg.querySelector("[data-memory-node][aria-label='Payments']") : null;
        const repo = svg ? svg.querySelector("[data-memory-node][aria-label='payments repository']") : null;
        if (!payments || !repo) return null;
        const paymentsBox = payments.getBoundingClientRect();
        const repoBox = repo.getBoundingClientRect();
        return { paymentsX: paymentsBox.x, paymentsW: paymentsBox.width, repoX: repoBox.x };
      });
      expect(boxes).not.toBeNull();
      expect(boxes?.paymentsW ?? 0).toBeGreaterThan(20);
      expect(boxes?.repoX ?? 0).toBeGreaterThan((boxes?.paymentsX ?? 0) + 20);
      await expect.poll(async () => {
        const visible = (await page.evaluate(`(() => {
          const node = document.querySelector(".memory-graph svg.memory-svg [data-memory-node][aria-label='Payments']");
          if (!node) return null;
          const rect = node.getBoundingClientRect();
          return { top: rect.top, bottom: rect.bottom, height: rect.height };
        })()`)) as { top: number; bottom: number; height: number } | null;
        if (visible === null || visible.height < 20) return false;
        return visible.top >= 0 && visible.bottom <= viewport.height + 1;
      }).toBe(true);
    }
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-memory-inspect`, testInfo);
    await page.getByRole("button", { name: "Close inspector" }).click();

    await page.getByRole("button", { name: "Tree", exact: true }).click();
    await expect(page.locator("[data-memory-view='tree']")).toBeVisible();
    expect(await page.locator("[data-memory-view='tree']").innerText()).not.toContain("Not set");
    expect(await page.locator("[data-memory-view='tree']").innerText()).not.toContain("Select failed");
    expect(await page.locator("[data-memory-view='tree']").innerText()).not.toContain("Charter · Accounts");
    await expect(page.locator("[data-memory-view='tree']").getByText("Charter · Workspace · Active").first()).toBeVisible();
    await expect(page.locator("[data-memory-view='tree']").getByText("No answer recorded yet.").first()).toBeVisible();
    await page.getByText("Connected Workspace Memory", { exact: true }).evaluate((node) => node.scrollIntoView({ block: "start" }));
    await expect(page.locator("[data-memory-view='tree'] .memory-node").first()).toBeVisible();
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-memory-tree`, testInfo);

    if (viewport.width >= 768) {
      await page.getByRole("button", { name: "Collapse sidebar" }).click();
      await expect(page.locator("#sidebar")).toBeVisible();
      await expect(page.getByRole("button", { name: "Expand sidebar" })).toBeVisible();
      const rail = await page.locator("#sidebar").boundingBox();
      expect(rail?.width ?? 0).toBeLessThan(88);
      await assertNoOverflow(page);
      await shot(page, `${viewport.tag}-sidebar-collapsed`, testInfo);
      await page.getByRole("button", { name: "Expand sidebar" }).click();
    }

    if (viewport.width < 768) await page.getByRole("button", { name: "Open menu" }).click();
    await expect(page.getByRole("button", { name: "Screen preview" }).filter({ visible: true })).toBeVisible();
    await page.getByRole("button", { name: "Screen preview" }).filter({ visible: true }).click();
    await expect(page.locator("#inspector")).toBeVisible();
    await expect(page.locator("#inspector")).toContainText("pay_test_1001");
    await expect(page.locator("#inspector")).toContainText("AUD 25.00");
    await expect(page.locator("#inspector")).toContainText("Captured");
    const inspectPad = (await page.evaluate(`(() => {
      const style = getComputedStyle(document.querySelector("#inspector"));
      return { top: Number.parseFloat(style.paddingTop), left: Number.parseFloat(style.paddingLeft) };
    })()`)) as { top: number; left: number };
    expect(inspectPad.top).toBeGreaterThanOrEqual(16);
    expect(inspectPad.left).toBeGreaterThanOrEqual(16);
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-screen-preview`, testInfo);
    await page.getByRole("button", { name: "Close inspector" }).click();

    await page.route("**/team/payments/workspace?*", async (route) => {
      await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Workspace unavailable" }) });
    });
    await page.reload();
    await expect(page.getByRole("heading", { name: "Could not load this workspace" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
    await expect(page.locator("#bot-switcher .monogram").first()).toBeVisible();
    if (viewport.width >= 768) {
      await expect(page.locator("#bot-switcher")).toContainText("Chief of Staff");
      await expect(page.locator("#bot-switcher")).toContainText("Compliance & Site Reliability");
      await expect(page.locator("#bot-switcher")).toContainText("Quality Assurance");
    } else {
      await expect(page.locator("#bot-switcher")).toContainText("Chief");
      await expect(page.locator("#bot-switcher")).toContainText("SRE");
      await expect(page.locator("#bot-switcher")).toContainText("QA");
    }
    await expect(page.locator("#message")).toBeDisabled();
    await expect(page.locator(".composer .send")).toBeDisabled();
    await expect(page.locator(".error-card")).toBeVisible();
    await expect(page.getByRole("button", { name: "Try again" })).toHaveClass(/solid/);
    const errorBox = await page.locator(".error-card").boundingBox();
    expect(errorBox).not.toBeNull();
    expect(errorBox?.height ?? 0).toBeLessThan(220);
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-error`, testInfo);
    await page.unroute("**/team/payments/workspace?*");
    await page.reload();
    await expect(page.getByRole("heading", { name: "payments workspace" })).toBeVisible();

    await goView(page, "Chat");
    await page.getByRole("button", { name: "Chat actions" }).filter({ visible: true }).click();
    await page.getByLabel("Search chat").fill("no-such-issue-204-query");
    await page.getByLabel("Search chat").press("Enter");
    await page.keyboard.press("Escape");
    await expect(page.getByText("No matching messages")).toBeVisible();
    await expect(page.getByRole("button", { name: "Clear search" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Clear search" })).toHaveClass(/solid/);
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-chat-empty-search`, testInfo);

    await signIn(page, "orders");
    await expect(page.locator("#chat-log")).toBeVisible();
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-orders-chat`, testInfo);
    await goView(page, "Tasks");
    await expect(page.getByLabel("Search tasks")).toBeVisible();
    await expect(page.getByText("No tasks yet")).toBeVisible();
    await expect(page.locator("#task-pager")).toBeEmpty();
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-orders-tasks`, testInfo);
    await goView(page, "Changes");
    await expect(page.getByLabel("Search changes")).toBeVisible();
    await expect(page.getByText("No changes yet")).toBeVisible();
    await expect(page.locator("#change-toolbar").getByRole("button", { name: "Flow Graph", exact: true })).toBeVisible();
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-orders-changes`, testInfo);
    await goView(page, "Memory & Bots");
    await expect(page.getByRole("heading", { name: "Activity", exact: true })).toBeVisible();
    await expect(page.getByText("No activity yet")).toBeVisible();
    await reveal(page, "Activity");
    await expect(page.locator("#panel-bots")).toContainText("No answer recorded yet.");
    expect(await page.locator("#panel-bots").innerText()).not.toContain("Waiting for an answer.");
    await assertNoOverflow(page);
    await shot(page, `${viewport.tag}-orders-memory`, testInfo);

    expect(errors.pageErrors).toEqual([]);
    expect(errors.consoleErrors).toEqual([]);
  });
}

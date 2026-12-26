import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { repoRoot } from "../../gate/src/repo-root.ts";
import { start } from "../../portal/src/server.ts";
import { openTeamStore } from "../../team-store/src/index.ts";
import { openWorkspaceMemory } from "../../team-store/src/workspace-memory.ts";
import { refreshRepoMemory } from "../src/memory-refresh.ts";

const demo = join(repoRoot(import.meta.url), "template/fixtures/demo");

process.env.TRIO_DELIVERY_MODE = "local";

async function withPortal(
  run: (input: { base: string; dir: string }) => Promise<void>,
  seed?: (dir: string) => void,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "trio-181-"));
  const secrets = join(dir, "secrets");
  writeFileSync(secrets, "team-payments-password=correct-horse\n", { mode: 0o600 });
  seed?.(dir);
  const server = start(0, { root: demo, secretsFile: secrets, dataDir: dir });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  try {
    await run({ base: `http://127.0.0.1:${address.port}`, dir });
  } finally {
    server.close();
    await once(server, "close");
    rmSync(dir, { recursive: true, force: true });
  }
}

test("chat, task, and change HTTP lists paginate and stay bounded", async () => {
  await withPortal(async ({ base }) => {
    const headers = { authorization: "Bearer correct-horse", "content-type": "application/json" };
    for (let index = 0; index < 12; index += 1) {
      const posted = await fetch(`${base}/team/payments/chat`, {
        method: "POST",
        headers,
        body: JSON.stringify({ message: `Scale chat ${index}` }),
      });
      assert.equal(posted.status, 200);
    }
    const messages = await fetch(`${base}/team/payments/messages?bot=chief-of-staff&page=1&pageSize=5`, { headers });
    assert.equal(messages.status, 200);
    const messageBody = (await messages.json()) as { items: unknown[]; total: number; page: number; pageSize: number };
    assert.equal(messageBody.page, 1);
    assert.equal(messageBody.pageSize, 5);
    assert.equal(messageBody.items.length, 5);
    assert.equal(messageBody.total >= 12, true);

    const tasks = await fetch(`${base}/team/payments/tasks?page=1&pageSize=5`, { headers });
    assert.equal(tasks.status, 200);
    const taskBody = (await tasks.json()) as { items: unknown[]; total: number; pageSize: number };
    assert.equal(taskBody.pageSize, 5);
    assert.equal(taskBody.items.length <= 5, true);

    const changes = await fetch(`${base}/team/payments/changes?page=1&pageSize=5`, { headers });
    assert.equal(changes.status, 200);
    const changeBody = (await changes.json()) as { items: unknown[]; pageSize: number };
    assert.equal(changeBody.pageSize, 5);
    assert.equal(changeBody.items.length <= 5, true);
  });
});

test("task HTTP lists honour oldest and failed-first sort", async () => {
  await withPortal(
    async ({ base }) => {
      const headers = { authorization: "Bearer correct-horse" };
      const oldest = await fetch(`${base}/team/payments/tasks?sort=oldest&pageSize=20`, { headers });
      assert.equal(oldest.status, 200);
      const oldestBody = (await oldest.json()) as { items: Array<{ id: string }> };
      assert.equal(oldestBody.items[0]?.id, "sort-old");
      const failed = await fetch(`${base}/team/payments/tasks?sort=failed&pageSize=20`, { headers });
      const failedBody = (await failed.json()) as { items: Array<{ id: string }> };
      assert.equal(failedBody.items[0]?.id, "sort-fail");
    },
    (dir) => {
      const store = openTeamStore({ team: "payments", dataDir: dir });
      store.upsertTask({
        id: "sort-old",
        title: "Older task",
        status: "in-progress",
        updatedAt: "2026-01-01T00:00:00.000Z",
      });
      store.upsertTask({
        id: "sort-new",
        title: "Newer task",
        status: "in-progress",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
      store.upsertTask({
        id: "sort-fail",
        title: "Failed task",
        status: "qa-failed",
        qaVerdict: "fail",
        updatedAt: "2026-06-01T00:00:00.000Z",
      });
      store.close();
    },
  );
});

test("archive and purge HTTP endpoints cover chats, tasks, and changes", async () => {
  await withPortal(
    async ({ base }) => {
      const headers = { authorization: "Bearer correct-horse", "content-type": "application/json" };
      const listed = await fetch(`${base}/team/payments/messages?bot=chief-of-staff&pageSize=20`, { headers });
      const messageBody = (await listed.json()) as { items: Array<{ id: string; text: string }> };
      const chat = messageBody.items.find((item) => item.text.includes("Archive this chat"));
      assert.ok(chat !== undefined);
      const archivedChat = await fetch(`${base}/team/payments/messages/archive`, {
        method: "POST",
        headers,
        body: JSON.stringify({ ids: [chat.id] }),
      });
      assert.equal(archivedChat.status, 200);
      const hidden = await fetch(`${base}/team/payments/messages?bot=chief-of-staff&pageSize=20`, { headers });
      const hiddenBody = (await hidden.json()) as { items: Array<{ id: string }> };
      assert.equal(hiddenBody.items.some((item) => item.id === chat.id), false);
      const shown = await fetch(`${base}/team/payments/messages?bot=chief-of-staff&archived=1&pageSize=20`, { headers });
      const shownBody = (await shown.json()) as { items: Array<{ id: string }> };
      assert.equal(shownBody.items.some((item) => item.id === chat.id), true);
      const badPurge = await fetch(`${base}/team/payments/messages/purge`, {
        method: "POST",
        headers,
        body: JSON.stringify({ ids: [chat.id], confirmCount: 9 }),
      });
      assert.equal(badPurge.status, 400);
      const purgedChat = await fetch(`${base}/team/payments/messages/purge`, {
        method: "POST",
        headers,
        body: JSON.stringify({ ids: [chat.id], confirmCount: 1 }),
      });
      assert.equal(purgedChat.status, 200);

      const taskList = await fetch(`${base}/team/payments/tasks?pageSize=20`, { headers });
      const taskBody = (await taskList.json()) as { items: Array<{ id: string }> };
      const task = taskBody.items.find((item) => item.id === "task-only");
      assert.ok(task !== undefined);
      const archivedTask = await fetch(`${base}/team/payments/tasks/archive`, {
        method: "POST",
        headers,
        body: JSON.stringify({ ids: [task.id] }),
      });
      assert.equal(archivedTask.status, 200);
      const purgedTask = await fetch(`${base}/team/payments/tasks/purge`, {
        method: "POST",
        headers,
        body: JSON.stringify({ ids: [task.id], confirmCount: 1 }),
      });
      assert.equal(purgedTask.status, 200);

      const changeList = await fetch(`${base}/team/payments/changes?pageSize=20`, { headers });
      assert.equal(changeList.status, 200);
      const changeBody = (await changeList.json()) as { items: Array<{ id: string }> };
      const change = changeBody.items.find((item) => item.id === "task-archive");
      assert.ok(change !== undefined);
      const archivedChange = await fetch(`${base}/team/payments/changes/archive`, {
        method: "POST",
        headers,
        body: JSON.stringify({ ids: [change.id] }),
      });
      assert.equal(archivedChange.status, 200);
      const hiddenChanges = await fetch(`${base}/team/payments/changes?pageSize=20`, { headers });
      const hiddenChangeBody = (await hiddenChanges.json()) as { items: Array<{ id: string }> };
      assert.equal(hiddenChangeBody.items.some((item) => item.id === change.id), false);
      const shownChanges = await fetch(`${base}/team/payments/changes?archived=1&pageSize=20`, { headers });
      const shownChangeBody = (await shownChanges.json()) as { items: Array<{ id: string }> };
      assert.equal(shownChangeBody.items.some((item) => item.id === change.id), true);
      const purgedChange = await fetch(`${base}/team/payments/changes/purge`, {
        method: "POST",
        headers,
        body: JSON.stringify({ ids: [change.id], confirmCount: 1 }),
      });
      assert.equal(purgedChange.status, 200);
    },
    (dir) => {
      const store = openTeamStore({ team: "payments", dataDir: dir });
      store.appendMessage({
        bot: "chief-of-staff",
        role: "user",
        text: "Archive this chat",
        blocks: [],
      });
      store.upsertTask({
        id: "task-only",
        title: "Archive this task",
        status: "in-progress",
      });
      store.upsertTask({
        id: "task-archive",
        title: "Archive this change",
        status: "qa-passed",
        issueUrl: "https://github.com/example/app/issues/4",
        pullUrl: "https://github.com/example/app/pull/5",
        qaVerdict: "pass",
      });
      store.close();
    },
  );
});

test("memory tree and graph HTTP views honour page and pageSize", async () => {
  await withPortal(
    async ({ base }) => {
      const headers = { authorization: "Bearer correct-horse" };
      const tree = await fetch(`${base}/team/payments/memory?view=tree&status=active&page=1&pageSize=10`, { headers });
      assert.equal(tree.status, 200);
      const treeBody = (await tree.json()) as {
        groups: Array<{ nodes: unknown[] }>;
        total: number;
        page: number;
        pageSize: number;
      };
      const treeCount = treeBody.groups.reduce((sum, group) => sum + group.nodes.length, 0);
      assert.equal(treeCount, 10);
      assert.equal(treeBody.pageSize, 10);
      assert.equal(treeBody.total >= 25, true);

      const graph = await fetch(`${base}/team/payments/memory?view=graph&status=active&page=2&pageSize=10`, { headers });
      const graphBody = (await graph.json()) as { nodes: unknown[]; total: number; page: number; pageSize: number };
      assert.equal(graphBody.nodes.length, 10);
      assert.equal(graphBody.page, 2);
      assert.equal(graphBody.pageSize, 10);
      assert.equal(graphBody.total >= 25, true);

      const oldest = await fetch(`${base}/team/payments/memory?status=active&type=Decision&q=HTTP&sort=oldest&pageSize=25`, { headers });
      assert.equal(oldest.status, 200);
      const oldestBody = (await oldest.json()) as { items: Array<{ title: string }> };
      assert.equal(oldestBody.items[0]?.title, "HTTP 0");
      const newest = await fetch(`${base}/team/payments/memory?status=active&type=Decision&q=HTTP&sort=newest&pageSize=25`, { headers });
      const newestBody = (await newest.json()) as { items: Array<{ title: string }> };
      assert.equal(newestBody.items[0]?.title, "HTTP 24");
    },
    (dir) => {
      const memory = openWorkspaceMemory({ dataDir: dir });
      try {
        for (let index = 0; index < 25; index += 1) {
          memory.writeFact({
            nodeKey: `decision:http-${index}`,
            type: "Decision",
            title: `HTTP ${index}`,
            content: `HTTP memory ${index}`,
            team: "payments",
            sourceRef: `seed:${index}`,
            createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
          });
        }
      } finally {
        memory.close();
      }
    },
  );
});

test("repo refresh indexes design tokens from the target tree", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-181-token-"));
  const root = mkdtempSync(join(tmpdir(), "trio-181-src-"));
  const memory = openWorkspaceMemory({ dataDir });
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "shop" }));
    writeFileSync(join(root, "src", "tokens.css"), ":root { --color-ink: #1c1917; --space-3: 0.75rem; }\n");
    writeFileSync(join(root, "src", "design-tokens.json"), JSON.stringify({ color: { accent: "#1d4ed8" } }));
    refreshRepoMemory(memory, {
      team: "payments",
      targetRoot: root,
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
    });
    const keys = memory.listNodes({ status: "active", pageSize: 100 }).items.map((node) => node.nodeKey);
    assert.equal(keys.some((key) => key.startsWith("token:")), true);
    const ink = memory.listNodes({ status: "active", query: "color-ink", pageSize: 20 }).items.find((node) => node.nodeKey.startsWith("token:"));
    assert.equal(ink?.content.includes("#1c1917"), true);
  } finally {
    memory.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

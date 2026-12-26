import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { openTeamStore } from "../src/index.ts";
import { openWorkspaceMemory } from "../src/workspace-memory.ts";

test("messages paginate, hide archived rows, and purge only after archive", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-store-msg-"));
  const store = openTeamStore({ team: "payments", dataDir });
  try {
    for (let index = 0; index < 25; index += 1) {
      store.appendMessage({
        bot: "chief-of-staff",
        role: index % 2 === 0 ? "user" : "assistant",
        text: `Message ${index}`,
        blocks: [],
      });
    }
    const latest = store.pageMessages({ bot: "chief-of-staff", page: 1, pageSize: 10 });
    assert.equal(latest.items.length, 10);
    assert.equal(latest.total, 25);
    assert.equal(latest.page, 1);
    assert.equal(latest.pageSize, 10);
    assert.equal(latest.items.at(-1)?.text, "Message 24");
    const earlier = store.pageMessages({ bot: "chief-of-staff", page: 2, pageSize: 10 });
    assert.equal(earlier.items.length, 10);
    assert.equal(earlier.items.at(-1)?.text, "Message 14");
    const target = latest.items[0];
    assert.ok(target !== undefined);
    store.archiveMessages([target.id]);
    const active = store.pageMessages({ bot: "chief-of-staff", page: 1, pageSize: 20 });
    assert.equal(active.total, 24);
    assert.equal(active.items.some((item) => item.id === target.id), false);
    const archived = store.pageMessages({ bot: "chief-of-staff", archived: true, page: 1, pageSize: 20 });
    assert.equal(archived.total, 1);
    assert.equal(archived.items[0]?.id, target.id);
    assert.throws(() => store.purgeMessages({ ids: [target.id], confirmCount: 2 }), /count/);
    const purged = store.purgeMessages({ ids: [target.id], confirmCount: 1 });
    assert.equal(purged.deleted, 1);
    assert.equal(store.pageMessages({ archived: true, pageSize: 20 }).total, 0);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("tasks and changes paginate, archive, and purge without dropping unrelated rows", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-store-task-"));
  const store = openTeamStore({ team: "payments", dataDir });
  try {
    for (let index = 0; index < 22; index += 1) {
      store.upsertTask({
        id: `task-${index}`,
        title: `Task ${index}`,
        status: index === 3 ? "qa-failed" : "qa-passed",
        ...(index < 18
          ? {
              issueUrl: `https://github.com/example/app/issues/${index + 1}`,
              pullUrl: `https://github.com/example/app/pull/${index + 10}`,
              qaVerdict: index === 3 ? "fail" : "pass",
            }
          : {}),
      });
    }
    const tasks = store.pageTasks({ page: 2, pageSize: 10 });
    assert.equal(tasks.items.length, 10);
    assert.equal(tasks.total, 22);
    const failed = store.pageTasks({ status: "failed", pageSize: 20 });
    assert.equal(failed.total, 1);
    const oldest = store.pageTasks({ sort: "oldest", pageSize: 50 });
    assert.equal(oldest.items[0]?.id, "task-0");
    const failedFirst = store.pageTasks({ sort: "failed", pageSize: 50 });
    assert.equal(failedFirst.items[0]?.id, "task-3");
    const changes = store.pageChanges({ page: 1, pageSize: 10 });
    assert.equal(changes.total, 18);
    assert.equal(changes.items.length, 10);
    store.archiveTasks(["task-0", "task-1"]);
    assert.equal(store.pageTasks({ pageSize: 50 }).total, 20);
    assert.equal(store.pageChanges({ pageSize: 50 }).total, 16);
    const archivedChanges = store.pageChanges({ archived: true, pageSize: 50 });
    assert.equal(archivedChanges.total, 2);
    assert.throws(() => store.purgeTasks({ ids: ["task-0"], confirmCount: 0 }), /count/);
    const purged = store.purgeChanges({ ids: ["task-0"], confirmCount: 1 });
    assert.equal(purged.deleted, 1);
    assert.equal(store.listTasks().some((task) => task.id === "task-0"), false);
    assert.equal(store.listTasks().some((task) => task.id === "task-2"), true);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("memory tree and graph views paginate instead of dumping every node", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-mem-page-"));
  const memory = openWorkspaceMemory({ dataDir });
  try {
    for (let index = 0; index < 25; index += 1) {
      memory.writeFact({
        nodeKey: `decision:window-${index}`,
        type: "Decision",
        title: `Window ${index}`,
        content: `Paged memory ${index}`,
        team: "payments",
        sourceRef: `seed:${index}`,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
      });
    }
    const tree = memory.tree({ status: "active", page: 1, pageSize: 10 });
    const treeCount = tree.groups.reduce((sum, group) => sum + group.nodes.length, 0);
    assert.equal(treeCount, 10);
    assert.equal(tree.total, 25);
    assert.equal(tree.page, 1);
    assert.equal(tree.pageSize, 10);
    const graph = memory.graph({ status: "active", page: 2, pageSize: 10 });
    assert.equal(graph.nodes.length, 10);
    assert.equal(graph.total, 25);
    assert.equal(graph.page, 2);
    assert.equal(graph.pageSize, 10);
    const newest = memory.listNodes({ status: "active", sort: "newest", pageSize: 25 });
    const oldest = memory.listNodes({ status: "active", sort: "oldest", pageSize: 25 });
    assert.equal(newest.items[0]?.title, "Window 24");
    assert.equal(oldest.items[0]?.title, "Window 0");
  } finally {
    memory.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

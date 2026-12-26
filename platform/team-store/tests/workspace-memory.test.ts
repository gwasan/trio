import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
  DEFAULT_DATA_DIR,
  openWorkspaceMemory,
  workspaceMemoryPath,
} from "../src/workspace-memory.ts";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "trio-wsmem-"));
}

test("workspace memory lives in one shared sqlite file with WAL and a busy timeout", () => {
  const dataDir = tempDir();
  const memory = openWorkspaceMemory({ dataDir });
  try {
    assert.equal(memory.file, workspaceMemoryPath(dataDir));
    assert.equal(memory.file.endsWith("workspace-memory.sqlite"), true);
    assert.equal(workspaceMemoryPath(), join(DEFAULT_DATA_DIR, "workspace-memory.sqlite"));
    const pragmas = memory.inspect();
    assert.equal(pragmas.journalMode.toLowerCase(), "wal");
    assert.equal(pragmas.busyTimeout >= 5000, true);
    const db = new DatabaseSync(memory.file);
    try {
      const journal = db.prepare("PRAGMA journal_mode").get() as { journal_mode?: string };
      assert.equal(String(journal.journal_mode).toLowerCase(), "wal");
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>;
      const names = tables.map((row) => row.name);
      assert.equal(names.includes("memory_nodes"), true);
      assert.equal(names.includes("memory_edges"), true);
    } finally {
      db.close();
    }
  } finally {
    memory.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("writing a fact with an existing node_key supersedes the previous active node", () => {
  const dataDir = tempDir();
  const memory = openWorkspaceMemory({ dataDir });
  try {
    const first = memory.writeFact({
      nodeKey: "charter:product-name",
      type: "ProductCharter",
      title: "Product name",
      content: "Northwind",
      team: "payments",
      sourceRef: "chat:1",
    });
    assert.equal(first.node.status, "active");
    const second = memory.writeFact({
      nodeKey: "charter:product-name",
      type: "ProductCharter",
      title: "Product name",
      content: "Contoso",
      team: "orders",
      sourceRef: "chat:2",
    });
    assert.equal(second.node.status, "active");
    assert.equal(second.superseded?.id, first.node.id);
    assert.equal(memory.getNode(first.node.id)?.status, "superseded");
    assert.equal(second.edge?.relation, "supersedes");
    assert.equal(second.edge?.fromId, second.node.id);
    assert.equal(second.edge?.toId, first.node.id);
    const active = memory.listNodes({ status: "active" });
    assert.equal(active.items.length, 1);
    assert.equal(active.items[0]?.content, "Contoso");
    const prompt = memory.activeContext({ team: "catalog", query: "product", limit: 8 });
    assert.equal(prompt.some((node) => node.content === "Northwind"), false);
    assert.equal(prompt.some((node) => node.content === "Contoso"), true);
  } finally {
    memory.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("an explicit supersedesId retires that node even when the node_key changes", () => {
  const dataDir = tempDir();
  const memory = openWorkspaceMemory({ dataDir });
  try {
    const first = memory.writeFact({
      nodeKey: "decision:refund-cap",
      type: "Decision",
      title: "Refund cap",
      content: "Refunds stop at the paid amount.",
      team: "payments",
      sourceRef: "chat:3",
    });
    const second = memory.writeFact({
      nodeKey: "rule:refund-cap",
      type: "DomainRule",
      title: "Refund cap",
      content: "Refunds stop at the paid amount plus tax.",
      team: "payments",
      sourceRef: "pr:12",
      supersedesId: first.node.id,
    });
    assert.equal(memory.getNode(first.node.id)?.status, "superseded");
    assert.equal(second.node.status, "active");
    assert.equal(memory.activeContext({ team: "orders", query: "refund", limit: 8 }).some((node) => node.id === first.node.id), false);
  } finally {
    memory.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("all teams read the same active graph and superseded nodes stay out of bot context", () => {
  const dataDir = tempDir();
  const payments = openWorkspaceMemory({ dataDir });
  const orders = openWorkspaceMemory({ dataDir });
  try {
    payments.writeFact({
      nodeKey: "contract:lookup-api",
      type: "ServiceContract",
      title: "Lookup API",
      content: "Lookup returns a verified contact card.",
      team: "payments",
      sourceRef: "chat:4",
    });
    const visible = orders.listNodes({ status: "active", team: "payments" });
    assert.equal(visible.items.some((node) => node.nodeKey === "contract:lookup-api"), true);
    payments.writeFact({
      nodeKey: "contract:lookup-api",
      type: "ServiceContract",
      title: "Lookup API",
      content: "Lookup returns a verified contact card and a confidence score.",
      team: "orders",
      sourceRef: "chat:5",
    });
    const context = orders.activeContext({ team: "orders", query: "lookup", limit: 8 });
    assert.equal(context.every((node) => node.status === "active"), true);
    assert.equal(context.some((node) => node.content.includes("confidence score")), true);
    assert.equal(context.some((node) => node.content === "Lookup returns a verified contact card."), false);
  } finally {
    payments.close();
    orders.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("archive hides a node from active context and bulk purge deletes old superseded or archived rows", () => {
  const dataDir = tempDir();
  const memory = openWorkspaceMemory({ dataDir });
  try {
    const live = memory.writeFact({
      nodeKey: "glossary:fare",
      type: "GlossaryTerm",
      title: "Fare",
      content: "The amount a customer pays.",
      team: "payments",
      sourceRef: "chat:6",
    });
    const stale = memory.writeFact({
      nodeKey: "decision:old-rule",
      type: "Decision",
      title: "Old rule",
      content: "A retired fact.",
      team: "support",
      sourceRef: "chat:7",
    });
    memory.archive(stale.node.id);
    assert.equal(memory.getNode(stale.node.id)?.status, "archived");
    assert.equal(memory.activeContext({ team: "payments", query: "retired", limit: 8 }).length, 0);
    const first = memory.writeFact({
      nodeKey: "charter:mission",
      type: "ProductCharter",
      title: "Mission",
      content: "Help a customer finish the job.",
      team: "catalog",
      sourceRef: "chat:8",
    });
    memory.writeFact({
      nodeKey: "charter:mission",
      type: "ProductCharter",
      title: "Mission",
      content: "Help a customer finish the job on the first try.",
      team: "catalog",
      sourceRef: "chat:9",
    });
    const purged = memory.purge({ ids: [stale.node.id, first.node.id] });
    assert.equal(purged.deleted >= 2, true);
    assert.equal(memory.getNode(stale.node.id), undefined);
    assert.equal(memory.getNode(first.node.id), undefined);
    assert.equal(memory.getNode(live.node.id)?.status, "active");
    const leftover = memory.writeFact({
      nodeKey: "decision:temp",
      type: "Decision",
      title: "Temp",
      content: "Temporary note.",
      team: "accounts",
      sourceRef: "chat:10",
    });
    memory.archive(leftover.node.id);
    const cutoff = memory.purge({ olderThan: new Date(Date.now() + 60_000).toISOString() });
    assert.equal(cutoff.deleted >= 1, true);
    assert.equal(memory.getNode(leftover.node.id), undefined);
  } finally {
    memory.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("listNodes paginates and filters by type, status, team, and query", () => {
  const dataDir = tempDir();
  const memory = openWorkspaceMemory({ dataDir });
  try {
    for (let index = 0; index < 25; index += 1) {
      memory.writeFact({
        nodeKey: `decision:item-${String(index).padStart(2, "0")}`,
        type: index % 2 === 0 ? "Decision" : "GlossaryTerm",
        title: `Item ${index}`,
        content: index === 7 ? "Needle fact for search." : `Fact number ${index}.`,
        team: index < 10 ? "payments" : "orders",
        sourceRef: `chat:${index}`,
      });
    }
    const page1 = memory.listNodes({ page: 1, pageSize: 10, status: "active" });
    assert.equal(page1.items.length, 10);
    assert.equal(page1.total, 25);
    assert.equal(page1.page, 1);
    assert.equal(page1.pageSize, 10);
    const page3 = memory.listNodes({ page: 3, pageSize: 10, status: "active" });
    assert.equal(page3.items.length, 5);
    const glossary = memory.listNodes({ type: "GlossaryTerm", status: "active", pageSize: 50 });
    assert.equal(glossary.items.every((node) => node.type === "GlossaryTerm"), true);
    const payments = memory.listNodes({ team: "payments", status: "active", pageSize: 50 });
    assert.equal(payments.total, 10);
    const search = memory.listNodes({ query: "needle", pageSize: 10 });
    assert.equal(search.total, 1);
    assert.equal(search.items[0]?.content.includes("Needle"), true);
  } finally {
    memory.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("tree, timeline, and graph views stay in sync after a supersede", () => {
  const dataDir = tempDir();
  const memory = openWorkspaceMemory({ dataDir });
  try {
    const squad = memory.writeFact({
      nodeKey: "squad:payments",
      type: "Squad",
      title: "payments",
      content: "Owns checkout.",
      team: "payments",
      sourceRef: "config:payments",
    });
    const contract = memory.writeFact({
      nodeKey: "contract:charge",
      type: "ServiceContract",
      title: "Charge API",
      content: "Charge captures a fare.",
      team: "payments",
      sourceRef: "repo:charge",
    });
    memory.addEdge({ fromId: squad.node.id, toId: contract.node.id, relation: "owns" });
    memory.writeFact({
      nodeKey: "charter:product-name",
      type: "ProductCharter",
      title: "Product name",
      content: "First name",
      team: "catalog",
      sourceRef: "chat:11",
    });
    const updated = memory.writeFact({
      nodeKey: "charter:product-name",
      type: "ProductCharter",
      title: "Product name",
      content: "Second name",
      team: "catalog",
      sourceRef: "chat:12",
    });
    const tree = memory.tree({ status: "active" });
    assert.equal(tree.groups.some((group) => group.id === "charter"), true);
    assert.equal(tree.groups.some((group) => group.id === "domain"), true);
    assert.equal(tree.groups.some((group) => group.id === "architecture"), true);
    assert.equal(tree.groups.some((group) => group.id === "squads"), true);
    const charter = tree.groups.find((group) => group.id === "charter");
    assert.equal(charter?.nodes.some((node) => node.content === "Second name"), true);
    assert.equal(charter?.nodes.some((node) => node.content === "First name"), false);
    const timeline = memory.timeline({ pageSize: 20 });
    assert.equal(timeline.items.some((item) => item.node.id === updated.node.id && item.supersededId !== undefined), true);
    const graph = memory.graph({ status: "active" });
    assert.equal(graph.nodes.some((node) => node.id === squad.node.id), true);
    assert.equal(graph.edges.some((edge) => edge.relation === "owns"), true);
    assert.equal(graph.nodes.every((node) => node.status === "active"), true);
  } finally {
    memory.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("concurrent WAL writers from two connections both commit", async () => {
  const dataDir = tempDir();
  const seed = openWorkspaceMemory({ dataDir });
  seed.close();
  const writer = `
    import { openWorkspaceMemory } from ${JSON.stringify(join(process.cwd(), "platform/team-store/src/workspace-memory.ts"))};
    const memory = openWorkspaceMemory({ dataDir: process.argv[1] });
    const team = process.argv[2];
    for (let index = 0; index < 20; index += 1) {
      memory.writeFact({
        nodeKey: "decision:" + team + "-" + index,
        type: "Decision",
        title: team + " " + index,
        content: "Concurrent fact " + team + " " + index,
        team,
        sourceRef: "wal:" + team + ":" + index,
      });
    }
    memory.close();
  `;
  try {
    await Promise.all(
      ["payments", "orders"].map(
        (team) =>
          new Promise<void>((resolve, reject) => {
            const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", writer, dataDir, team], {
              stdio: ["ignore", "pipe", "pipe"],
            });
            let stderr = "";
            child.stderr.on("data", (chunk: Buffer) => {
              stderr += chunk.toString("utf8");
            });
            child.on("error", reject);
            child.on("close", (code) => {
              if (code === 0) resolve();
              else reject(new Error(stderr || `writer ${team} exited ${String(code)}`));
            });
          }),
      ),
    );
    const memory = openWorkspaceMemory({ dataDir });
    try {
      const listed = memory.listNodes({ status: "active", pageSize: 100 });
      assert.equal(listed.total, 40);
    } finally {
      memory.close();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

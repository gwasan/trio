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
import { handleChat, snapshot } from "../src/engine.ts";
import { refreshRepoMemory } from "../src/memory-refresh.ts";

const demo = join(repoRoot(import.meta.url), "template/fixtures/demo");

process.env.TRIO_DELIVERY_MODE = "local";

test("a fact remembered in one team chat is active for every connected team", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-wsmem-http-"));
  const secrets = join(dir, "secrets");
  writeFileSync(secrets, "team-payments-password=correct-horse\nteam-orders-password=other-horse\n", { mode: 0o600 });
  const server = start(0, { root: demo, secretsFile: secrets, dataDir: dir });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const remembered = await fetch(`${base}/team/payments/chat`, {
      method: "POST",
      headers: { authorization: "Bearer correct-horse", "content-type": "application/json" },
      body: JSON.stringify({ message: "Remember the harbour refund rule" }),
    });
    assert.equal(remembered.status, 200);

    const ordersMemory = await fetch(`${base}/team/orders/memory?status=active&q=harbour`, {
      headers: { authorization: "Bearer other-horse" },
    });
    assert.equal(ordersMemory.status, 200);
    const ordersPayload = (await ordersMemory.json()) as { items: Array<{ content: string; status: string; team: string }> };
    assert.equal(ordersPayload.items.some((item) => item.content.includes("harbour refund") && item.status === "active"), true);

    const paymentsMemory = await fetch(`${base}/team/payments/memory?view=tree&status=active`, {
      headers: { authorization: "Bearer correct-horse" },
    });
    const tree = (await paymentsMemory.json()) as { groups: Array<{ id: string; nodes: unknown[] }> };
    assert.equal(tree.groups.some((group) => group.id === "squads" && group.nodes.length > 0), true);
  } finally {
    server.close();
    await once(server, "close");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("updating a fact through HTTP supersedes the old node and bots skip the stale text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-wsmem-super-"));
  const secrets = join(dir, "secrets");
  writeFileSync(secrets, "team-payments-password=correct-horse\n", { mode: 0o600 });
  const server = start(0, { root: demo, secretsFile: secrets, dataDir: dir });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const created = await fetch(`${base}/team/payments/memory`, {
      method: "POST",
      headers: { authorization: "Bearer correct-horse", "content-type": "application/json" },
      body: JSON.stringify({
        nodeKey: "charter:product-name",
        type: "ProductCharter",
        title: "Product name",
        content: "Northwind",
        sourceRef: "chat:seed",
      }),
    });
    assert.equal(created.status, 200);
    const first = (await created.json()) as { node: { id: string } };
    const edited = await fetch(`${base}/team/payments/memory`, {
      method: "POST",
      headers: { authorization: "Bearer correct-horse", "content-type": "application/json" },
      body: JSON.stringify({
        id: first.node.id,
        title: "Product name",
        content: "Contoso",
      }),
    });
    assert.equal(edited.status, 200);
    const revision = (await edited.json()) as { node: { id: string; content: string }; superseded?: { id: string } };
    assert.equal(revision.node.content, "Contoso");
    assert.equal(revision.superseded?.id, first.node.id);

    const active = await fetch(`${base}/team/payments/memory?status=active&q=Contoso`, {
      headers: { authorization: "Bearer correct-horse" },
    });
    const activeBody = (await active.json()) as { items: Array<{ content: string }> };
    assert.equal(activeBody.items.some((item) => item.content === "Contoso"), true);
    assert.equal(activeBody.items.some((item) => item.content === "Northwind"), false);

    const stale = await fetch(`${base}/team/payments/memory?status=superseded&q=Northwind`, {
      headers: { authorization: "Bearer correct-horse" },
    });
    const staleBody = (await stale.json()) as { items: Array<{ content: string; status: string }> };
    assert.equal(staleBody.items.some((item) => item.content === "Northwind" && item.status === "superseded"), true);
  } finally {
    server.close();
    await once(server, "close");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("archive and bulk purge HTTP endpoints retire nodes without touching active facts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-wsmem-purge-"));
  const secrets = join(dir, "secrets");
  writeFileSync(secrets, "team-payments-password=correct-horse\n", { mode: 0o600 });
  const server = start(0, { root: demo, secretsFile: secrets, dataDir: dir });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const created = await fetch(`${base}/team/payments/memory`, {
      method: "POST",
      headers: { authorization: "Bearer correct-horse", "content-type": "application/json" },
      body: JSON.stringify({
        nodeKey: "decision:purge-me",
        type: "Decision",
        title: "Purge me",
        content: "Temporary workspace fact.",
        sourceRef: "chat:purge",
      }),
    });
    const body = (await created.json()) as { node: { id: string } };
    const archived = await fetch(`${base}/team/payments/memory/archive`, {
      method: "POST",
      headers: { authorization: "Bearer correct-horse", "content-type": "application/json" },
      body: JSON.stringify({ id: body.node.id }),
    });
    assert.equal(archived.status, 200);
    const purged = await fetch(`${base}/team/payments/memory/purge`, {
      method: "POST",
      headers: { authorization: "Bearer correct-horse", "content-type": "application/json" },
      body: JSON.stringify({ ids: [body.node.id] }),
    });
    assert.equal(purged.status, 200);
    const purgeBody = (await purged.json()) as { deleted: number };
    assert.equal(purgeBody.deleted, 1);
    const missing = await fetch(`${base}/team/payments/memory?q=Temporary%20workspace`, {
      headers: { authorization: "Bearer correct-horse" },
    });
    const missingBody = (await missing.json()) as { items: unknown[] };
    assert.equal(missingBody.items.length, 0);
  } finally {
    server.close();
    await once(server, "close");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("superseded workspace memory is excluded from the bot prompt", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-wsmem-prompt-"));
  const store = openTeamStore({ team: "payments", dataDir });
  const memory = openWorkspaceMemory({ dataDir });
  const prompts: string[] = [];
  try {
    memory.writeFact({
      nodeKey: "charter:product-name",
      type: "ProductCharter",
      title: "Product name",
      content: "StaleName",
      team: "payments",
      sourceRef: "chat:old",
    });
    memory.writeFact({
      nodeKey: "charter:product-name",
      type: "ProductCharter",
      title: "Product name",
      content: "FreshName",
      team: "orders",
      sourceRef: "chat:new",
    });
    const ctx = {
      team: "payments",
      store,
      dataDir,
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      provider: {
        id: "openai-compatible" as const,
        modelId: "test",
        complete: async (request: { message: string }) => {
          prompts.push(request.message);
          return JSON.stringify({ reply: "Noted.", diagram: "", options: [] });
        },
      },
    };
    await handleChat(ctx, "chief-of-staff", "What is the product name?");
    assert.equal(prompts.length > 0, true);
    assert.equal(prompts.some((prompt) => prompt.includes("FreshName")), true);
    assert.equal(prompts.some((prompt) => prompt.includes("StaleName")), false);
    const snap = snapshot(ctx);
    assert.equal(snap.workspaceMemory.nodes.some((node) => node.content === "FreshName" && node.status === "active"), true);
    assert.equal(snap.workspaceMemory.nodes.some((node) => node.content === "StaleName"), false);
  } finally {
    memory.close();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("repo refresh writes deterministic repository, route, schema, and package nodes", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-wsmem-repo-"));
  const root = mkdtempSync(join(tmpdir(), "trio-wsmem-src-"));
  const memory = openWorkspaceMemory({ dataDir });
  try {
    mkdirSync(join(root, "src", "routes"), { recursive: true });
    mkdirSync(join(root, "schemas"), { recursive: true });
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ name: "shop", workspaces: ["packages/ledger"] }, null, 2),
    );
    mkdirSync(join(root, "packages", "ledger"), { recursive: true });
    writeFileSync(join(root, "packages", "ledger", "package.json"), JSON.stringify({ name: "@shop/ledger" }));
    writeFileSync(join(root, "src", "routes", "health.ts"), "export const path = '/health';\n");
    writeFileSync(join(root, "schemas", "contact.schema.json"), JSON.stringify({ title: "Contact" }));
    writeFileSync(join(root, "openapi.yaml"), "openapi: 3.0.3\npaths:\n  /health:\n    get:\n      responses:\n        '200':\n          description: up\n");
    const first = refreshRepoMemory(memory, {
      team: "payments",
      targetRoot: root,
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
    });
    assert.equal(first.written > 0, true);
    const keys = memory.listNodes({ status: "active", pageSize: 100 }).items.map((node) => node.nodeKey);
    assert.equal(keys.includes("repo:shop"), true);
    assert.equal(keys.some((key) => key.startsWith("route:")), true);
    assert.equal(keys.some((key) => key.startsWith("schema:")), true);
    assert.equal(keys.some((key) => key.startsWith("package:")), true);
    assert.equal(keys.some((key) => key.startsWith("api:")), true);
    const nodes = memory.listNodes({ status: "active", pageSize: 100 }).items;
    const repo = nodes.find((node) => node.nodeKey === "repo:shop");
    const pkg = nodes.find((node) => node.nodeKey.startsWith("package:"));
    const route = nodes.find((node) => node.nodeKey.startsWith("route:"));
    assert.ok(repo !== undefined && pkg !== undefined && route !== undefined);
    const edges = memory.listEdges();
    assert.equal(edges.some((edge) => edge.fromId === repo.id && edge.toId === pkg.id && edge.relation === "owns"), true);
    assert.equal(edges.some((edge) => edge.fromId === repo.id && edge.toId === route.id && edge.relation === "implements"), true);
    writeFileSync(join(root, "src", "routes", "health.ts"), "export const path = '/healthz';\n");
    refreshRepoMemory(memory, {
      team: "payments",
      targetRoot: root,
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
    });
    const refreshedRoute = memory.listNodes({ status: "active", query: "health", pageSize: 20 }).items.find((node) => node.nodeKey.startsWith("route:"));
    assert.equal(refreshedRoute?.content.includes("/healthz"), true);
    const superseded = memory.listNodes({ status: "superseded", pageSize: 50 }).items.filter((node) => node.nodeKey.startsWith("route:"));
    assert.equal(superseded.length >= 1, true);
  } finally {
    memory.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("memory list pagination stays bounded for a large graph", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-wsmem-page-"));
  const secrets = join(dir, "secrets");
  writeFileSync(secrets, "team-payments-password=correct-horse\n", { mode: 0o600 });
  const memory = openWorkspaceMemory({ dataDir: dir });
  try {
    for (let index = 0; index < 45; index += 1) {
      memory.writeFact({
        nodeKey: `decision:page-${index}`,
        type: "Decision",
        title: `Page ${index}`,
        content: `Paged fact ${index}`,
        team: "payments",
        sourceRef: `seed:${index}`,
      });
    }
  } finally {
    memory.close();
  }
  const server = start(0, { root: demo, secretsFile: secrets, dataDir: dir });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const page = await fetch(`${base}/team/payments/memory?page=2&pageSize=20&status=active`, {
      headers: { authorization: "Bearer correct-horse" },
    });
    assert.equal(page.status, 200);
    const body = (await page.json()) as { items: unknown[]; total: number; page: number; pageSize: number };
    assert.equal(body.page, 2);
    assert.equal(body.pageSize, 20);
    assert.equal(body.items.length, 20);
    assert.equal(body.total >= 45, true);
  } finally {
    server.close();
    await once(server, "close");
    rmSync(dir, { recursive: true, force: true });
  }
});

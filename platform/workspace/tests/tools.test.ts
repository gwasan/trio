import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { repoRoot } from "../../gate/src/repo-root.ts";
import { createWorkspaceMcpServer } from "../src/mcp.ts";
import { workspaceChatTool, workspaceSnapshotTool } from "../src/tools.ts";

process.env.TRIO_DELIVERY_MODE = "local";

const demo = join(repoRoot(import.meta.url), "template/fixtures/demo");

test("typed workspace tools keep team stores isolated", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-tools-"));
  try {
    await workspaceChatTool({
      team: "payments",
      root: demo,
      dataDir,
      message: "Remember the harbour refund rule",
    });
    const payments = workspaceSnapshotTool({ team: "payments", root: demo, dataDir });
    const orders = workspaceSnapshotTool({ team: "orders", root: demo, dataDir });
    assert.equal(payments.messages.some((message) => message.text.includes("harbour refund")), true);
    assert.equal(orders.messages.length, 0);
    assert.equal(JSON.stringify(orders.messages).includes("harbour refund"), false);
    assert.equal(orders.memory.length, 0);
    assert.equal(
      orders.workspaceMemory.nodes.some((node) => node.content.includes("harbour refund") && node.status === "active"),
      true,
    );
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("workspace MCP tools expose chat and snapshot for one team", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-mcp-"));
  const server = createWorkspaceMcpServer();
  const client = new Client({ name: "trio-workspace-test", version: "0.3.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    const chat = await client.callTool({
      name: "workspace_chat",
      arguments: {
        team: "payments",
        root: demo,
        dataDir,
        message: "Add a receipt note on the fare",
      },
    });
    const chatText = Array.isArray(chat.content) ? String((chat.content[0] as { text?: string }).text ?? "") : "";
    assert.match(chatText, /approve-build/);
    const snap = await client.callTool({
      name: "workspace_snapshot",
      arguments: { team: "orders", root: demo, dataDir },
    });
    const snapText = Array.isArray(snap.content) ? String((snap.content[0] as { text?: string }).text ?? "") : "";
    assert.equal(snapText.includes("receipt note"), false);
  } finally {
    await client.close();
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

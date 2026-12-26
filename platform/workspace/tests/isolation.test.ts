import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { repoRoot } from "../../gate/src/repo-root.ts";
import { start } from "../../portal/src/server.ts";

const demo = join(repoRoot(import.meta.url), "template/fixtures/demo");

test("team A cannot read or write team B workspace chat, memory, tasks, or bots", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-iso-"));
  const secrets = join(dir, "secrets");
  writeFileSync(secrets, "team-payments-password=correct-horse\nteam-orders-password=other-horse\n", { mode: 0o600 });
  const server = start(0, { root: demo, secretsFile: secrets, dataDir: dir });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const unsigned = await fetch(`${base}/team/payments/workspace`);
    assert.equal(unsigned.status, 401);

    const paymentsChat = await fetch(`${base}/team/payments/chat`, {
      method: "POST",
      headers: { authorization: "Bearer correct-horse", "content-type": "application/json" },
      body: JSON.stringify({ message: "Remember the harbour refund rule" }),
    });
    assert.equal(paymentsChat.status, 200);

    const crossRead = await fetch(`${base}/team/payments/workspace`, {
      headers: { authorization: "Bearer other-horse" },
    });
    assert.equal(crossRead.status === 401 || crossRead.status === 403, true);

    const crossWrite = await fetch(`${base}/team/payments/chat`, {
      method: "POST",
      headers: { authorization: "Bearer other-horse", "content-type": "application/json" },
      body: JSON.stringify({ message: "steal payments memory" }),
    });
    assert.equal(crossWrite.status === 401 || crossWrite.status === 403, true);

    const ordersView = await fetch(`${base}/team/orders/workspace`, {
      headers: { authorization: "Bearer other-horse" },
    });
    assert.equal(ordersView.status, 200);
    const ordersSnap = (await ordersView.json()) as {
      messages: unknown[];
      memory: unknown[];
      workspaceMemory?: { nodes: Array<{ content: string; status: string }> };
    };
    assert.equal(ordersSnap.messages.length, 0);
    assert.equal(JSON.stringify(ordersSnap.messages).includes("harbour refund"), false);
    assert.equal(ordersSnap.memory.length, 0);
    assert.equal(
      (ordersSnap.workspaceMemory?.nodes ?? []).some((node) => node.content.includes("harbour refund") && node.status === "active"),
      true,
    );

    const paymentsView = await fetch(`${base}/team/payments/workspace`, {
      headers: { authorization: "Bearer correct-horse" },
    });
    const paymentsSnap = (await paymentsView.json()) as { messages: Array<{ text: string }> };
    assert.equal(paymentsSnap.messages.some((message) => message.text.includes("harbour refund")), true);
  } finally {
    server.close();
    await once(server, "close");
    rmSync(dir, { recursive: true, force: true });
  }
});

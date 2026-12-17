import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { forget, openMemory, recall, remember, start } from "./memory.mjs";

test("memory keeps one team's facts away from another", () => {
  const db = openMemory(":memory:");
  try {
    remember(db, "payments", "harbour ferry");
    remember(db, "orders", "harbour ferry");
    assert.deepEqual(recall(db, "orders", "harbour"), ["harbour ferry"]);
    forget(db, "orders", "harbour ferry");
    assert.deepEqual(recall(db, "payments", ""), ["harbour ferry"]);
    assert.deepEqual(recall(db, "orders", ""), []);
  } finally {
    db.close();
  }
});

test("the memory server stores facts in sqlite for one team", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-memory-"));
  const file = join(dir, "memory.sqlite");
  const server = start(0, file);
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok", backend: "sqlite" });
    const saved = await fetch(`${base}/remember`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ team: "payments", text: "fare 1001" }),
    });
    assert.equal(saved.status, 200);
    const other = await fetch(`${base}/recall`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ team: "orders", query: "fare" }),
    });
    assert.deepEqual(await other.json(), { facts: [] });
    const same = await fetch(`${base}/recall`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ team: "payments", query: "fare" }),
    });
    assert.deepEqual(await same.json(), { facts: ["fare 1001"] });
  } finally {
    server.close();
    await once(server, "close");
  }
  const again = openMemory(file);
  try {
    assert.deepEqual(recall(again, "payments", "fare"), ["fare 1001"]);
  } finally {
    again.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { forget, recall, remember, start } from "./memory.mjs";

test("memory keeps one team's facts away from another", () => {
  let rows = [];
  rows = remember(rows, "payments", "harbour ferry");
  rows = remember(rows, "orders", "harbour ferry");
  assert.deepEqual(recall(rows, "orders", "harbour"), ["harbour ferry"]);
  rows = forget(rows, "orders", "harbour ferry");
  assert.deepEqual(recall(rows, "payments", ""), ["harbour ferry"]);
  assert.deepEqual(recall(rows, "orders", ""), []);
});

test("the memory server stores facts on disk for one team", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-memory-"));
  const file = join(dir, "memory.json");
  const server = start(0, file);
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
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
    rmSync(dir, { recursive: true, force: true });
  }
});

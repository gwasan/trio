import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SqliteTeamMemory } from "../src/memory.js";

test("team A cannot read or forget team B's memory", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "trio-memory-"));
  const file = path.join(directory, "memory.db");
  const memory = new SqliteTeamMemory(file);
  const stored = await memory.remember("payments", "A refund over the paid amount is refused");
  await memory.remember("orders", "A refund over the paid amount is refused");

  const orders = await memory.recall("orders", "refund");
  const payments = await memory.recall("payments", "refund");
  assert.equal(orders.length, 1);
  assert.equal(payments.length, 1);
  assert.notEqual(orders[0]?.id, payments[0]?.id);
  assert.equal(payments[0]?.id, stored.id);

  const injected = await memory.recall("payments", "' OR team != 'payments");
  assert.deepEqual(injected, []);
  assert.deepEqual(await memory.recall("orders", ""), []);

  memory.saveMachine("payments", "pay-1", "{\"retryCount\":1}");
  assert.equal(memory.loadMachine("orders", "pay-1"), undefined);
  assert.equal(memory.loadMachine("payments", "pay-1"), "{\"retryCount\":1}");
  const stolen = await memory.forget("orders", stored.id);
  assert.equal(stolen.forgotten, false);
  assert.equal((await memory.recall("payments", "refund")).length, 1);

  const removed = await memory.forget("payments", stored.id);
  assert.equal(removed.forgotten, true);
  assert.deepEqual(await memory.recall("payments", "refund"), []);
  assert.equal((await memory.recall("orders", "refund")).length, 1);
  memory.close();

  const reopened = new SqliteTeamMemory(file);
  const stillThere = await reopened.recall("orders", "refund");
  assert.equal(stillThere.length, 1);
  assert.deepEqual(await reopened.recall("payments", "refund"), []);
  assert.equal(reopened.loadMachine("payments", "pay-1"), "{\"retryCount\":1}");
  assert.equal(reopened.loadMachine("orders", "pay-1"), undefined);
  reopened.close();
});

test("rejects a team name that is not a single path segment", async () => {
  const memory = new SqliteTeamMemory(":memory:");
  await assert.rejects(() => memory.remember("../payments", "secret"), /not allowed/);
  await assert.rejects(() => memory.recall("Payments", "secret"), /not allowed/);
  memory.close();
});

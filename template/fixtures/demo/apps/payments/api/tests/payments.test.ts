import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { health, listPayments, team } from "../src/index.ts";

const seed = JSON.parse(readFileSync(new URL("../seed/payments.json", import.meta.url), "utf8")) as unknown;

test("the public entry point is the payments team", () => {
  assert.equal(team, "payments");
  assert.deepEqual(health(), { status: "ok" });
});

test("listPayments returns the seeded test fares", () => {
  const payments = listPayments(seed);
  assert.equal(payments[0]?.id, "pay_test_1001");
  assert.equal(payments[0]?.description, "Test fare, harbour ferry");
  assert.equal(payments[1]?.status, "refunded");
});

test("a seed that is not the contract is refused", () => {
  assert.throws(() => listPayments({ payments: [{ id: "real_card" }] }), /Fix: edit apps\/payments\/api\/seed\/payments.json/);
});

test("the OpenAPI file names the health and list operations", () => {
  const spec = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8");
  assert.match(spec, /operationId: getHealth/);
  assert.match(spec, /operationId: listPayments/);
  assert.match(spec, /\/v1\/payments/);
});

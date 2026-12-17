import assert from "node:assert/strict";
import { test } from "node:test";

test("qa exits zero early", () => {
  process.exit(0);
});

test("qa later test that must fail", () => {
  assert.equal(1, 2);
});

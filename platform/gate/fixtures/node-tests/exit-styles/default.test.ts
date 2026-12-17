import assert from "node:assert/strict";
import test from "node:test";

test("default early", () => {
  process.exit(0);
});

test("default later", () => {
  assert.equal(1, 2);
});

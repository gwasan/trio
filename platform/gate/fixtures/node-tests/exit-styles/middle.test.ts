import assert from "node:assert/strict";
import { test } from "node:test";

test("middle before", () => {});
test("middle early", () => {
  process.exit(0);
});
test("middle later", () => {
  assert.equal(1, 2);
});

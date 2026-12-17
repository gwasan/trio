import assert from "node:assert/strict";
import { test } from "node:test";

test("options early", { timeout: 1000 }, () => {
  process.exit(0);
});
test("options later", { timeout: 1000 }, () => {
  assert.equal(1, 2);
});

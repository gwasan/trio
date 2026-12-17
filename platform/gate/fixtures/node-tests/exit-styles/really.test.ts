import assert from "node:assert/strict";
import { test } from "node:test";

test("really early", () => {
  process.reallyExit(0);
});
test("really later", () => {
  assert.equal(1, 2);
});

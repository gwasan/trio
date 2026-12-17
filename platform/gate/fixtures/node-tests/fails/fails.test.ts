import assert from "node:assert/strict";
import { test } from "node:test";

test("the assertion fails", () => {
  assert.equal(1, 2);
});

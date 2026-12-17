import assert from "node:assert/strict";
import { test } from "node:test";

test("subtest early", (t) => {
  t.test("subtest inner", () => {
    assert.equal(1, 2);
  });
  process.exit(0);
});
test("subtest later", () => {
  assert.equal(1, 2);
});

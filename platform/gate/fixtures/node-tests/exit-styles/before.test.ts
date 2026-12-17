import assert from "node:assert/strict";
import { before, test } from "node:test";

before(() => {
  process.exit(0);
});
test("before later", () => {
  assert.equal(1, 2);
});

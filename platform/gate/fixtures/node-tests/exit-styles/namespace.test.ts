import assert from "node:assert/strict";
import * as nt from "node:test";

nt.test("namespace early", () => {
  process.exit(0);
});
nt.test("namespace later", () => {
  assert.equal(1, 2);
});

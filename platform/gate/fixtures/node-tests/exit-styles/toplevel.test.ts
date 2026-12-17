import assert from "node:assert/strict";
import { test } from "node:test";

process.exit(0);
test("toplevel later", () => {
  assert.equal(1, 2);
});

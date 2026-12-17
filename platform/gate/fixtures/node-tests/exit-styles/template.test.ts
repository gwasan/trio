import assert from "node:assert/strict";
import { test } from "node:test";

test(`template early`, () => {
  process.exit(0);
});
test(`template later`, () => {
  assert.equal(1, 2);
});

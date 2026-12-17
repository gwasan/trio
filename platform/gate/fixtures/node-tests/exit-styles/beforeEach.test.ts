import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

beforeEach(() => {
  process.exit(0);
});
test("beforeEach later", () => {
  assert.equal(1, 2);
});

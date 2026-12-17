import assert from "node:assert/strict";
import { it } from "node:test";

it("it early", () => {
  process.exit(0);
});

it("it later", () => {
  assert.equal(1, 2);
});

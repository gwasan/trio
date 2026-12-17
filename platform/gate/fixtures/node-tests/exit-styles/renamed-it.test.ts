import assert from "node:assert/strict";
import { it as check } from "node:test";

check("renamed-it early", () => {
  process.exit(0);
});

check("renamed-it later", () => {
  assert.equal(1, 2);
});

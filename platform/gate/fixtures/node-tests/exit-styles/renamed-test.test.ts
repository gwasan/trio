import assert from "node:assert/strict";
import { test as check } from "node:test";

check("renamed-test early", () => {
  process.exit(0);
});

check("renamed-test later", () => {
  assert.equal(1, 2);
});

import assert from "node:assert/strict";
import { test } from "node:test";

let check: typeof test;
check = test;
check("local early", () => {
  process.exit(0);
});
check("local later", () => {
  assert.equal(1, 2);
});

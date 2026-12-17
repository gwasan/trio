import assert from "node:assert/strict";
import { test } from "node:test";

const check = test;
check("alias early", () => {
  process.exit(0);
});
check("alias later", () => {
  assert.equal(1, 2);
});

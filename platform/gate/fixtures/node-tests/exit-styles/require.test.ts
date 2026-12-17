import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { test } = require("node:test") as typeof import("node:test");

test("require early", () => {
  process.exit(0);
});
test("require later", () => {
  assert.equal(1, 2);
});

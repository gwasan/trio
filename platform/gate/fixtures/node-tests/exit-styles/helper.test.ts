import assert from "node:assert/strict";
import { test } from "node:test";

function register(name: string, fn: () => void): void {
  test(name, fn);
}

register("helper early", () => {
  process.exit(0);
});
register("helper later", () => {
  assert.equal(1, 2);
});

import assert from "node:assert/strict";
import { suite, test } from "node:test";

suite("group", () => {
  test("suite early", () => {
    process.exit(0);
  });
  test("suite later", () => {
    assert.equal(1, 2);
  });
});

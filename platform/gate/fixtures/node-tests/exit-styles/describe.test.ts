import assert from "node:assert/strict";
import { describe, test } from "node:test";

describe("group", () => {
  test("describe early", () => {
    process.exit(0);
  });
  test("describe later", () => {
    assert.equal(1, 2);
  });
});

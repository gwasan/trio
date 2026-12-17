import { test } from "node:test";

test("the process exits", () => {
  process.exit(1);
});

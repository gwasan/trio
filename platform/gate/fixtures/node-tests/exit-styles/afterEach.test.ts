import { afterEach, test } from "node:test";

afterEach(() => {
  process.exit(0);
});
test("afterEach ran", () => {});

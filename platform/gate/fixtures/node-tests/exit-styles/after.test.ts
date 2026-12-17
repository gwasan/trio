import { after, test } from "node:test";

after(() => {
  process.exit(0);
});
test("after ran", () => {});

import { test } from "@playwright/test";

test("skips inside the body", async () => {
  test.skip();
});

test("marks fixme inside the body", async () => {
  test.fixme();
});

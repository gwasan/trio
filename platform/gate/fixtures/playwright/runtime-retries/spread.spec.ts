import { test } from "@playwright/test";

const opts = { retries: 2 };
test.describe.configure({ ...opts });

test("fails once so the retry is recorded", async ({}, testInfo) => {
  if (testInfo.retry < 1) throw new Error("first attempt");
});

import { test } from "@playwright/test";

const k = "retries";
test.describe.configure({ [k]: 2 });

test("fails once so the retry is recorded", async ({}, testInfo) => {
  if (testInfo.retry < 1) throw new Error("first attempt");
});

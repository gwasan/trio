import { test } from "@playwright/test";

const retries = 2;

test.describe.configure({ retries });

test("runs", () => {});

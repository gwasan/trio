import { test } from "@playwright/test";

test["describe"]["configure"]({ retries: 2 });

test("runs", () => {});

import assert from "node:assert/strict";
import { test } from "node:test";

import { team } from "../src/index.ts";

test("accounts public entry names the team", () => {
  assert.equal(team, "accounts");
});

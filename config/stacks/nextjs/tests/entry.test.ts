import assert from "node:assert/strict";
import { test } from "node:test";

import { health, team, title } from "../src/index.ts";

test("the screen names the team", () => {
  assert.equal(team, "{{team}}");
  assert.equal(title(), "{{team}}");
  assert.deepEqual(health(), { status: "ok" });
});

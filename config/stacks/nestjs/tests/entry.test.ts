import assert from "node:assert/strict";
import { test } from "node:test";

import { health, team } from "../src/index.ts";

test("the public entry point names the team", () => {
  assert.equal(team, "{{team}}");
  assert.deepEqual(health(), { status: "ok" });
});

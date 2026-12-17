import assert from "node:assert/strict";
import { test } from "node:test";

import { renderScreen, team } from "../src/index.ts";

test("orders screen placeholder names the team", () => {
  assert.equal(team, "orders");
  assert.match(renderScreen(), /No screen in this step/);
  assert.match(renderScreen(), /<h1>orders<\/h1>/);
});

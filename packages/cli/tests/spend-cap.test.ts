import assert from "node:assert/strict";
import { test } from "node:test";

import { spendCapFrom } from "../src/dev-ports.ts";

test("run.spend_cap_usd is a number greater than 0", () => {
  assert.equal(spendCapFrom("app: demo\n"), undefined);
  assert.equal(spendCapFrom("run:\n  spend_cap_usd: 0.5\n"), 0.5);
  assert.throws(() => spendCapFrom("run:\n  spend_cap_usd: 0\n"), /greater than 0/);
  assert.throws(() => spendCapFrom("run:\n  spend_cap_usd: -1\n"), /greater than 0/);
  assert.throws(() => spendCapFrom("run:\n  spend_cap_usd: nope\n"), /greater than 0/);
});

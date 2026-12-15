import assert from "node:assert/strict";
import { test } from "node:test";

import { renderPaymentsMain, team } from "../src/index.ts";

test("the payments screen shows the seeded fare and escapes text", () => {
  assert.equal(team, "payments");
  const html = renderPaymentsMain([
    {
      id: "pay_test_1001",
      amount_cents: 2500,
      currency: "AUD",
      status: "captured",
      description: "Test fare <script>",
    },
  ]);
  assert.match(html, /pay_test_1001/);
  assert.match(html, /AUD 25.00/);
  assert.match(html, /Test fare &lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
});

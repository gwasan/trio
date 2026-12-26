import assert from "node:assert/strict";
import { test } from "node:test";

import { renderIndex, renderPassword } from "../src/page.ts";
import { renderWorkspace } from "../../workspace/src/page.ts";

test("the password gate is a centered card with a 44px field and Open workspace", () => {
  const html = renderPassword("payments", ["payments", "orders"]);
  assert.match(html, /<h1>Sign in<\/h1>/);
  assert.match(html, /Open workspace/);
  assert.match(html, /max-width: 400px|width: min\(400px, 100%\)/);
  assert.match(html, /#f6f4ef/);
  assert.match(html, /#0b1f3f/);
  assert.match(html, /min-height: var\(--tap\)/);
  assert.match(html, /border-radius: 12px/);
  assert.equal(/vibe.?ad|true.?contact/i.test(html), false);
});

test("the home page lists teams on the paper canvas", () => {
  const html = renderIndex(["payments"], new Set(["payments"]));
  assert.match(html, /<h1>Teams<\/h1>/);
  assert.match(html, /#f6f4ef/);
});

test("the workspace drops the tab bar and empty screen pane", () => {
  const html = renderWorkspace({
    team: "orders",
    teams: ["payments", "orders"],
    screenHtml: "<h1>orders</h1><p>No screen in this step.</p>",
  });
  assert.match(html, /Memory &amp; Bots/);
  assert.match(html, /Message the chief of staff for orders/);
  assert.equal(html.includes("nav class=\"tabs\""), false);
  assert.equal(html.includes("No screen in this step."), false);
  assert.equal(html.includes("id=\"live-screen\""), false);
});

test("a real screen stays in a template until preview opens", () => {
  const html = renderWorkspace({
    team: "payments",
    teams: ["payments"],
    screenHtml: "<h1>Payments</h1><p>pay_test_1001</p>",
  });
  assert.match(html, /id="live-screen"/);
  assert.match(html, /Screen preview/);
  assert.equal(html.includes("No screen in this step."), false);
});

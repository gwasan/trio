import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import { renderIndex } from "../src/page.ts";
import { start } from "../src/server.ts";

const teams = ["lookup", "verification", "alerts", "operations", "architecture", "compliance-sre"] as const;

test("the demo home page keeps a mobile viewport tag and wrapping team links", () => {
  const html = renderIndex([...teams], new Set(["lookup"]));
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  assert.match(html, /verification/);
  assert.match(html, /flex-wrap:\s*wrap/);
});

test("login cookies gain Secure on HTTPS and stay usable on local HTTP", async () => {
  const secret = "harbour-ferry";
  const server = start(0, { payments: secret, orders: "other-team" });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const base = `http://127.0.0.1:${(address as AddressInfo).port}`;
  try {
    const local = await fetch(`${base}/team/payments`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `password=${encodeURIComponent(secret)}`,
    });
    const localCookie = local.headers.get("set-cookie") ?? "";
    assert.match(localCookie, /trio_payments=/);
    assert.equal(/\bSecure\b/i.test(localCookie), false);

    const https = await fetch(`${base}/team/payments`, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-forwarded-proto": "https",
      },
      body: `password=${encodeURIComponent(secret)}`,
    });
    const httpsCookie = https.headers.get("set-cookie") ?? "";
    assert.match(httpsCookie, /trio_payments=/);
    assert.match(httpsCookie, /\bSecure\b/);
  } finally {
    server.close();
    await once(server, "close");
  }
});

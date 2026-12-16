import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import { start } from "../src/server.ts";

test("the portal serves seeded payments and the chat panel", async () => {
  const server = start(0);
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const port = (address as AddressInfo).port;
  try {
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok" });

    const list = await fetch(`http://127.0.0.1:${port}/v1/payments`);
    const body = (await list.json()) as { payments: Array<{ id: string }> };
    assert.equal(body.payments[0]?.id, "pay_test_1001");

    const page = await fetch(`http://127.0.0.1:${port}/team/payments`);
    const html = await page.text();
    assert.match(html, /pay_test_1001/);
    assert.match(html, /Test fare, harbour ferry/);
    assert.match(html, /id="chat"/);
    assert.equal(html.includes("disabled"), false);
    assert.match(html, /Message the chief of staff for payments/);

    const posted = await fetch(`http://127.0.0.1:${port}/team/payments/chat`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "message=Refund+the+fare",
    });
    assert.equal(posted.status, 200);
    const chat = await posted.text();
    assert.match(chat, /id="reply"/);
    assert.match(chat, /Chief of staff \(payments\): Refund the fare/);

    const orders = await fetch(`http://127.0.0.1:${port}/team/orders`);
    assert.match(await orders.text(), /No screen in this step/);
  } finally {
    server.close();
    await once(server, "close");
  }
});

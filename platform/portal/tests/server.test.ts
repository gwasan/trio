import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { repoRoot } from "../../gate/src/repo-root.ts";
import { start } from "../src/server.ts";

const demo = join(repoRoot(import.meta.url), "template/fixtures/demo");

test("the portal serves seeded payments and the chat panel", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-portal-"));
  const secrets = join(dir, "secrets");
  writeFileSync(
    secrets,
    "team-payments-password=correct-horse\nteam-orders-password=other-horse\n",
    { mode: 0o600 },
  );
  const server = start(0, { root: demo, secretsFile: secrets });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const port = address.port;
  try {
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok" });

    const locked = await fetch(`http://127.0.0.1:${port}/team/payments`);
    assert.equal(locked.status, 200);
    const lockedHtml = await locked.text();
    assert.match(lockedHtml, /Password/);
    assert.doesNotMatch(lockedHtml, /pay_test_1001/);
    const lockedBearer = await fetch(`http://127.0.0.1:${port}/team/payments`, {
      headers: { authorization: "Bearer wrong-horse" },
    });
    assert.equal(lockedBearer.status, 401);
    const lockedBasic = await fetch(`http://127.0.0.1:${port}/team/payments`, {
      headers: { authorization: `Basic ${Buffer.from("payments:wrong-horse", "utf8").toString("base64")}` },
    });
    assert.equal(lockedBasic.status, 401);

    const wrong = await fetch(`http://127.0.0.1:${port}/v1/payments`, {
      headers: { authorization: "Bearer wrong-horse" },
    });
    assert.equal(wrong.status, 401);

    const list = await fetch(`http://127.0.0.1:${port}/v1/payments`, {
      headers: { authorization: "Bearer correct-horse" },
    });
    const body = (await list.json()) as { payments: Array<{ id: string }> };
    assert.equal(body.payments[0]?.id, "pay_test_1001");

    const page = await fetch(`http://127.0.0.1:${port}/team/payments`, {
      headers: { authorization: "Bearer correct-horse" },
    });
    const html = await page.text();
    assert.match(html, /pay_test_1001/);
    assert.match(html, /Test fare, harbour ferry/);
    assert.match(html, /id="chat"/);
    assert.equal(/<textarea id="message"[^>]*disabled/.test(html), false);
    assert.equal(/<button class="send"[^>]*disabled/.test(html), false);
    assert.match(html, /Message the chief of staff for payments/);
    assert.match(html, /payments workspace/);
    assert.match(html, />Tasks</);
    assert.match(html, />Changes</);

    const noPassword = await fetch(`http://127.0.0.1:${port}/team/payments/chat`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "message=Refund+the+fare",
    });
    assert.equal(noPassword.status, 401);
    const wrongChat = await fetch(`http://127.0.0.1:${port}/team/payments/chat`, {
      method: "POST",
      headers: { authorization: "Bearer wrong-horse", "content-type": "application/x-www-form-urlencoded" },
      body: "message=Refund+the+fare",
    });
    assert.equal(wrongChat.status, 401);
    const otherTeam = await fetch(`http://127.0.0.1:${port}/team/payments/chat`, {
      method: "POST",
      headers: { authorization: "Bearer other-horse", "content-type": "application/x-www-form-urlencoded" },
      body: "message=Refund+the+fare",
    });
    assert.equal(otherTeam.status, 401);

    const posted = await fetch(`http://127.0.0.1:${port}/team/payments/chat`, {
      method: "POST",
      headers: { authorization: "Bearer correct-horse", "content-type": "application/x-www-form-urlencoded" },
      body: "message=Refund+the+fare",
    });
    assert.equal(posted.status, 200);
    const chat = await posted.text();
    assert.match(chat, /id="reply"/);
    assert.match(chat, /The chief of staff will take this to the team/);
    assert.equal(chat.includes("Chief of staff (payments): Refund the fare"), false);

    const orders = await fetch(`http://127.0.0.1:${port}/team/orders`, {
      headers: { authorization: "Bearer other-horse" },
    });
    const ordersHtml = await orders.text();
    assert.match(ordersHtml, /orders workspace/);
    assert.equal(ordersHtml.includes("No screen in this step."), false);
  } finally {
    server.close();
    await once(server, "close");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GET /favicon.ico returns 204", async () => {
  const server = start(0, { root: demo });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  try {
    const icon = await fetch(`http://127.0.0.1:${address.port}/favicon.ico`);
    assert.equal(icon.status, 204);
    assert.equal(await icon.text(), "");
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("a team page names the missing setting and hides the submitted password", async () => {
  const previousFile = process.env.TRIO_SECRETS_FILE;
  const previousDev = process.env.TRIO_DEV_SECRETS;
  delete process.env.TRIO_SECRETS_FILE;
  delete process.env.TRIO_DEV_SECRETS;
  const server = start(0, { root: demo });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const secret = "xyzsecretvalue";
  try {
    const page = await fetch(`http://127.0.0.1:${address.port}/team/payments`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `password=${secret}`,
    });
    assert.equal(page.status, 401);
    const html = await page.text();
    assert.match(html, /Set TRIO_SECRETS_FILE\./);
    assert.match(html, /Set TRIO_DEV_SECRETS\./);
    assert.equal(html.includes(secret), false);
  } finally {
    if (previousFile === undefined) delete process.env.TRIO_SECRETS_FILE;
    else process.env.TRIO_SECRETS_FILE = previousFile;
    if (previousDev === undefined) delete process.env.TRIO_DEV_SECRETS;
    else process.env.TRIO_DEV_SECRETS = previousDev;
    server.close();
    await once(server, "close");
  }
});

test("a secrets file inside the app tree is ignored", async () => {
  const server = start(0, { root: demo, secretsFile: join(demo, "config/portal.yaml") });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  try {
    const page = await fetch(`http://127.0.0.1:${address.port}/team/payments`, {
      headers: { authorization: "Bearer secret://team-payments-password" },
    });
    assert.equal(page.status, 401);
    assert.doesNotMatch(await page.text(), /pay_test_1001/);
    const unsigned = await fetch(`http://127.0.0.1:${address.port}/team/payments`);
    assert.equal(unsigned.status, 200);
    assert.match(await unsigned.text(), /Password/);
  } finally {
    server.close();
    await once(server, "close");
  }
});

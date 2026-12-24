import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { loadPasswordFile } from "../src/passwords.ts";
import { start } from "../src/server.ts";

const password = "harbour-ferry";

function basic(team: string, value: string): string {
  return `Basic ${Buffer.from(`${team}:${value}`, "utf8").toString("base64")}`;
}

test("a team page asks for that team's password when a password file is loaded", async () => {
  const server = start(0, { payments: password, orders: "other-team" });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const base = `http://127.0.0.1:${(address as AddressInfo).port}`;
  try {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);

    const locked = await fetch(`${base}/team/payments`);
    assert.equal(locked.status, 200);
    assert.equal(locked.headers.get("www-authenticate"), null);
    const lockedHtml = await locked.text();
    assert.match(lockedHtml, /Password/);
    assert.doesNotMatch(lockedHtml, /pay_test_1001/);

    const wrong = await fetch(`${base}/team/payments`, {
      headers: { authorization: basic("payments", "other-team") },
    });
    assert.equal(wrong.status, 401);

    const opened = await fetch(`${base}/team/payments`, {
      headers: { authorization: basic("payments", password) },
    });
    assert.equal(opened.status, 200);
    const openedHtml = await opened.text();
    assert.match(openedHtml, /pay_test_1001/);
    assert.match(openedHtml, /payments workspace/);

    const api = await fetch(`${base}/v1/payments`);
    assert.equal(api.status, 401);
    const apiOpen = await fetch(`${base}/v1/payments`, {
      headers: { authorization: basic("payments", password) },
    });
    assert.equal(apiOpen.status, 200);
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("the password file loader rejects a missing file and an empty password", () => {
  assert.equal(loadPasswordFile(undefined), undefined);
  assert.throws(() => loadPasswordFile("/tmp/trio-missing-passwords.json"), /Fix:/);
  const dir = mkdtempSync(join(tmpdir(), "trio-passwords-"));
  try {
    const file = join(dir, "passwords.json");
    writeFileSync(file, JSON.stringify({ payments: "" }));
    assert.throws(() => loadPasswordFile(file), /Fix:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the stack portal serves the home page, app links, and the password login for local teams", async () => {
  const secret = "s3cr3t-payments-pw-999";
  process.env.TRIO_TEAMS = "payments,orders";
  const server = start(0, { payments: secret, orders: "orders-pw-111" });
  delete process.env.TRIO_TEAMS;
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const base = `http://127.0.0.1:${(address as AddressInfo).port}`;
  try {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok", role: "portal" });

    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200);
    assert.match(home.headers.get("content-type") ?? "", /text\/html/i);
    const homeHtml = await home.text();
    assert.ok(homeHtml.length > 100);
    assert.match(homeHtml, /href="\/payments"/);
    assert.match(homeHtml, /href="\/team\/payments"/);
    assert.equal(homeHtml.includes(secret), false);

    const unauth = await fetch(`${base}/team/payments`, { redirect: "manual" });
    assert.equal(unauth.status, 200);
    const unauthHtml = await unauth.text();
    assert.match(unauthHtml, /<form/i);
    assert.match(unauthHtml, /password/i);
    assert.equal(unauthHtml.includes(secret), false);
    assert.equal(unauth.headers.get("www-authenticate"), null);

    const wrongBasic = await fetch(`${base}/team/payments`, { headers: { authorization: basic("payments", "wrong") } });
    assert.equal(wrongBasic.status, 401);

    const goodBasic = await fetch(`${base}/team/payments`, { headers: { authorization: basic("payments", secret) } });
    assert.equal(goodBasic.status, 200);
    const basicHtml = await goodBasic.text();
    assert.match(basicHtml, /href="\/payments"/);
    assert.equal(basicHtml.includes(secret), false);

    const formPost = await fetch(`${base}/team/payments`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `password=${encodeURIComponent(secret)}`,
    });
    assert.equal(formPost.status, 200);
    const setCookie = formPost.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /trio_payments=/);
    const withCookie = await fetch(`${base}/team/payments`, { headers: { cookie: setCookie.split(";")[0] ?? "" } });
    assert.equal(withCookie.status, 200);
    assert.equal((await withCookie.text()).includes(secret), false);

    const unknown = await fetch(`${base}/team/unknown`);
    assert.equal(unknown.status, 404);
  } finally {
    server.close();
    await once(server, "close");
  }
});

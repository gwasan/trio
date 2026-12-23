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

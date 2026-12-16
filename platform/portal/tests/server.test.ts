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
    assert.equal(locked.status, 401);
    assert.doesNotMatch(await locked.text(), /pay_test_1001/);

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
    assert.match(html, /No agent is connected in this step/);

    const orders = await fetch(`http://127.0.0.1:${port}/team/orders`, {
      headers: { authorization: "Bearer other-horse" },
    });
    assert.match(await orders.text(), /No screen in this step/);
  } finally {
    server.close();
    await once(server, "close");
    rmSync(dir, { recursive: true, force: true });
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
  } finally {
    server.close();
    await once(server, "close");
  }
});

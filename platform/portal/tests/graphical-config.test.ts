import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Server } from "node:http";

import { start } from "../src/server.ts";

function appRoot(flag: boolean | undefined): { root: string; secrets: string } {
  const root = mkdtempSync(join(tmpdir(), "trio-portal-ui-"));
  const secrets = join(tmpdir(), `trio-portal-secret-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(join(root, "config"), { recursive: true });
  writeFileSync(
    join(root, "config/portal.yaml"),
    "links:\n  - team: payments\n    path: /team/payments\n    password_secret: secret://team-payments-password\n",
  );
  const ui = flag === undefined ? "" : `ui:\n  graphical_answers: ${flag}\n`;
  writeFileSync(
    join(root, "trio.config.yaml"),
    `git:\n  url: https://github.com/example-owner/example-app.git\n${ui}`,
  );
  writeFileSync(secrets, "team-payments-password=correct-horse\n", { mode: 0o600 });
  return { root, secrets };
}

async function listen(server: Server): Promise<number> {
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return address.port;
}

test("ui.graphical_answers in trio.config.yaml turns JSON chat on, and omitting it leaves the chief", async () => {
  const on = appRoot(true);
  const off = appRoot(undefined);
  const onServer = start(0, { root: on.root, secretsFile: on.secrets, graphicalFixtures: true });
  const onPort = await listen(onServer);
  const offServer = start(0, { root: off.root, secretsFile: off.secrets });
  const offPort = await listen(offServer);
  try {
    const graphical = await fetch(`http://127.0.0.1:${onPort}/team/payments/chat`, {
      method: "POST",
      headers: { authorization: "Bearer correct-horse", "content-type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    });
    const graphicalType = graphical.headers.get("content-type") ?? "";
    const graphicalBody = await graphical.text();
    assert.equal(graphical.status === 404, false);
    assert.match(graphicalType, /application\/json/);
    assert.equal(graphicalBody.includes("The chief of staff will take this to the team."), false);
    const parsed = JSON.parse(graphicalBody) as { messages?: unknown; error?: unknown };
    assert.equal(parsed.messages !== undefined || parsed.error !== undefined, true);

    const chief = await fetch(`http://127.0.0.1:${offPort}/team/payments/chat`, {
      method: "POST",
      headers: { authorization: "Bearer correct-horse", "content-type": "application/x-www-form-urlencoded" },
      body: "message=Draft+a+refund+spec",
    });
    const chiefBody = await chief.text();
    assert.equal(chief.status, 200);
    assert.match(chiefBody, /The chief of staff will take this to the team/);

    const workspace = await fetch(`http://127.0.0.1:${offPort}/team/payments/chat`, {
      method: "POST",
      headers: { authorization: "Bearer correct-horse", "content-type": "application/json" },
      body: JSON.stringify({ message: "hello" }),
    });
    const workspaceType = workspace.headers.get("content-type") ?? "";
    const workspaceBody = await workspace.text();
    assert.equal(workspace.status, 200);
    assert.match(workspaceType, /application\/json/);
    assert.match(workspaceBody, /chief-of-staff/);
  } finally {
    onServer.closeAllConnections();
    offServer.closeAllConnections();
    onServer.close();
    offServer.close();
    rmSync(on.root, { recursive: true, force: true });
    rmSync(off.root, { recursive: true, force: true });
    rmSync(on.secrets, { force: true });
    rmSync(off.secrets, { force: true });
  }
});

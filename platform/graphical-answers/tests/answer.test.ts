import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { repoRoot } from "../../gate/src/repo-root.ts";
import { start } from "../../portal/src/server.ts";
import { answerTurn, type ChatResult } from "../src/answer.ts";
import { GRAPHICAL_FAILURE } from "../src/telemetry.ts";
import { componentNames } from "../src/messages.ts";
import { inWindow } from "../src/features.ts";
import { mergedPullRequests } from "../src/github.ts";
import { fixtureRoot } from "../src/paths.ts";
import { parseGitMoves, preferStoredMoves, readSqliteMoves } from "../src/states.ts";

const root = repoRoot(import.meta.url);
const now = new Date("2026-12-16T00:00:00Z");
const transitions = join(root, "config/transitions.yaml");

function ask(body: unknown, team = "payments") {
  return answerTurn({
    team,
    body,
    appRoot: root,
    transitionsFile: transitions,
    fixtures: true,
    now,
    token: "",
    tokenEnv: "GITHUB_TOKEN",
    repository: "gwasan/trio",
  });
}

function component(result: ChatResult): string {
  return typeof result.body.component === "string" ? result.body.component : "";
}

function diagram(result: ChatResult): string {
  const messages = result.body.messages as { updateComponents?: { components?: { diagram?: string }[] } }[];
  return messages[1]?.updateComponents?.components?.[0]?.diagram ?? "";
}

test("the three catalog requests build validated answers from fixtures", async () => {
  const pulls = await ask({ text: "show me a list of pull requests merged" });
  assert.equal(pulls.status, 200);
  assert.equal(pulls.body.component, "Table");
  assert.equal(component(pulls), "Table");
  assert.match(JSON.stringify(pulls.body.messages), /Record the fare/);
  assert.doesNotMatch(JSON.stringify(pulls.body.messages), /Draft a fare note/);

  const features = await ask({ text: "show me a list of big and small features" });
  assert.equal(features.body.component, "GroupedList");
  const grouped = JSON.stringify(features.body.messages);
  assert.match(grouped, /Record a large fare change/);
  assert.match(grouped, /Three checks on a fare/);
  assert.match(grouped, /Show a small fare/);
  assert.match(grouped, /An old cancelled fare/);

  const machine = await ask({ text: "give me a state machine of last week's work" });
  assert.equal(machine.body.component, "MermaidDiagram");
  assert.match(diagram(machine), /escalated/);
  assert.doesNotMatch(diagram(machine), /cancelled/);

  const clicked = await ask({
    version: "v0.9",
    action: { name: "show_state", surfaceId: "graphical", sourceComponentId: "root", timestamp: now.toISOString(), context: { state: "escalated" } },
  });
  assert.equal(clicked.body.component, "Table");
  assert.match(JSON.stringify(clicked.body.messages), /payments-week-big/);
  assert.doesNotMatch(JSON.stringify(clicked.body.messages), /payments-week-small/);

  const detail = await ask({
    version: "v0.9",
    action: { name: "open_row", surfaceId: "graphical", sourceComponentId: "root", timestamp: now.toISOString(), context: { id: "payments-week-big" } },
  });
  assert.equal(detail.body.component, "Table");
  assert.match(JSON.stringify(detail.body.messages), /"big"/);
  const unknown = await ask({ text: "draw html" });
  assert.equal(unknown.status, 200);
  assert.deepEqual(componentNames(unknown.body.messages), ["Text"]);
  assert.equal(JSON.stringify(unknown.body.messages).includes("<"), false);

  const chart = await ask({ text: "show me a chart of feature sizes" });
  assert.equal(chart.body.component, "Chart");
  const stat = await ask({ text: "how many specs are there" });
  assert.equal(stat.body.component, "Stat");
  assert.match(JSON.stringify(stat.body.messages), /"4"/);
  const card = (stat.body.messages as { updateComponents?: { components?: { label?: string }[] } }[])[1]?.updateComponents?.components?.[0];
  assert.equal(card?.label, "specs");
  assert.notEqual(card?.label, "Features");
  const form = await ask({ text: "ask me for a word to filter features" });
  assert.equal(form.body.component, "Column");
  assert.ok(componentNames(form.body.messages).includes("TextField"));
});

test("a failed model reply is plain text and is not the fixture view", async () => {
  const reply = await answerTurn({
    team: "payments",
    body: { text: "how many specs are there" },
    appRoot: root,
    transitionsFile: transitions,
    fixtures: true,
    now,
    token: "",
    tokenEnv: "GITHUB_TOKEN",
    repository: "gwasan/trio",
    model: { async compose() { return { not: "catalog" }; } },
  });
  assert.equal(reply.status, 200);
  assert.equal(reply.body.failed, true);
  assert.equal(reply.body.fallback, false);
  assert.equal(reply.body.error, GRAPHICAL_FAILURE);
  assert.equal(reply.body.messages, undefined);
  assert.equal(JSON.stringify(reply.body).includes("Record the fare"), false);
});

test("state changes outside the last 7 days stay out of the diagram", () => {
  assert.equal(inWindow("2026-12-09", now, 7), true);
  assert.equal(inWindow("2026-12-08", now, 7), false);
  assert.equal(inWindow("2026-12-16", now, 7), true);
});

test("git subjects and sqlite rows are read without echoing a token", async () => {
  const parsed = parseGitMoves("2026-12-14T01:02:03Z\tmove payments-week-small: requested -> spec-drafted\nnope\n", "payments");
  assert.deepEqual(parsed, [{ id: "payments-week-small", team: "payments", from: "requested", to: "spec-drafted", at: "2026-12-14" }]);
  const fileMove = { id: "payments-file", team: "payments", from: "requested", to: "cancelled", at: "2026-12-14" };
  const sqliteMove = { id: "payments-sqlite", team: "payments", from: "requested", to: "spec-drafted", at: "2026-12-14" };
  assert.deepEqual(preferStoredMoves([sqliteMove], [fileMove]), [sqliteMove]);
  const dir = mkdtempSync(join(tmpdir(), "trio-graphical-"));
  const database = join(dir, "data/work-items.sqlite");
  mkdirSync(join(dir, "data"));
  const db = new DatabaseSync(database);
  db.exec("create table state_changes (item_id text, team text, from_state text, to_state text, at text)");
  db.prepare("insert into state_changes (item_id, team, from_state, to_state, at) values (?, ?, ?, ?, ?)").run(
    "payments-sqlite",
    "payments",
    "requested",
    "spec-drafted",
    "2026-12-14",
  );
  db.close();
  assert.deepEqual(await readSqliteMoves(database, "payments"), [sqliteMove]);
  rmSync(dir, { recursive: true, force: true });
});

test("merged pull requests use the fixture and never put a token in an error", async () => {
  const secret = "fixture-token-value";
  let called = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request) => {
    called += 1;
    const href = String(url);
    assert.equal(href.includes(secret), false);
    throw new Error(secret);
  }) as typeof fetch;
  try {
    const rows = await mergedPullRequests({
      repository: "gwasan/trio",
      token: secret,
      tokenEnv: "GITHUB_TOKEN",
      fixtures: true,
      fixtureFile: join(fixtureRoot(), "merged-prs.json"),
    });
    assert.equal(called, 0);
    assert.deepEqual(rows.map((row) => row.number), ["18", "17"]);
    await assert.rejects(
      () =>
        mergedPullRequests({
          repository: "gwasan/trio",
          token: secret,
          tokenEnv: "GITHUB_TOKEN",
          fixtures: false,
          fixtureFile: join(fixtureRoot(), "merged-prs.json"),
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, "Fix: GitHub could not be reached.");
        assert.equal(error.message.includes(secret), false);
        return true;
      },
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("the chat panel stays with the chief of staff when graphical answers are off", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-portal-flag-"));
  const secrets = join(dir, "secrets");
  writeFileSync(secrets, "team-payments-password=correct-horse\n", { mode: 0o600 });
  const server = start(0, { root: join(root, "template/fixtures/demo"), secretsFile: secrets });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  try {
    const page = await fetch(`http://127.0.0.1:${address.port}/team/payments`, {
      headers: { authorization: "Bearer correct-horse" },
    });
    const html = await page.text();
    assert.match(html, /Message the chief of staff for payments/);
    assert.match(html, /payments workspace/);
    assert.equal(html.includes("graphical-form"), false);
    const chat = await fetch(`http://127.0.0.1:${address.port}/team/payments/chat`, {
      method: "POST",
      headers: { authorization: "Bearer correct-horse", "content-type": "application/x-www-form-urlencoded" },
      body: "message=Refund+the+fare",
    });
    assert.equal(chat.status, 200);
    assert.match(await chat.text(), /id="reply"/);
    const script = await fetch(`http://127.0.0.1:${address.port}/graphical/chat.js`);
    assert.equal(script.status, 404);
  } finally {
    server.close();
    await once(server, "close");
    rmSync(dir, { recursive: true, force: true });
  }
});

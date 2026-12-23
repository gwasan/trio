import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { openTeamStore, teamStorePath } from "../src/index.ts";

test("each team store writes only its own state.db and keeps structured chat payloads", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-store-"));
  const payments = openTeamStore({ team: "payments", dataDir });
  const orders = openTeamStore({ team: "orders", dataDir });
  try {
    assert.equal(payments.file, teamStorePath(dataDir, "payments"));
    assert.equal(payments.file.endsWith(join("teams", "payments", "state.db")), true);
    payments.appendMessage({
      bot: "chief-of-staff",
      role: "assistant",
      text: "Pick a plan.",
      blocks: [{ kind: "option-card", payload: { ranked: ["ship", "revise"] } }],
      selection: { cardId: "plan-1", optionIds: ["ship"] },
    });
    payments.remember("Refunds over the paid amount are refused.");
    payments.upsertTask({
      id: "task-1",
      title: "Refuse a large refund",
      status: "qa",
      issueUrl: "https://github.com/example/app/issues/1",
      pullUrl: "https://github.com/example/app/pull/2",
      qaVerdict: "pass",
      qaEvidence: "screenshot:refund.png",
    });
    payments.upsertBot({
      id: "sre",
      role: "Watch incidents",
      skills: "Read logs and recommend a fix",
      tools: ["logs"],
      triggers: ["alert"],
      limits: "No production change without a yes",
    });
    payments.recordHandoff({
      issueUrl: "https://github.com/example/app/issues/9",
      sourceTeam: "payments",
      targetTeam: "orders",
      status: "open",
    });
    payments.recordApproval({ cardId: "plan-1", optionIds: ["ship"], actor: "owner" });

    assert.equal(payments.listMessages()[0]?.selection?.optionIds[0], "ship");
    assert.equal(payments.recall("refunds").length, 1);
    assert.equal(payments.listTasks()[0]?.qaVerdict, "pass");
    assert.equal(payments.listBots()[0]?.role, "Watch incidents");
    assert.equal(payments.listHandoffs()[0]?.targetTeam, "orders");
    assert.equal(payments.listApprovals()[0]?.cardId, "plan-1");
    assert.equal(orders.listMessages().length, 0);
    assert.equal(orders.recall("refunds").length, 0);
  } finally {
    payments.close();
    orders.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a team store rejects cross-team path traversal and foreign ids", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-store-iso-"));
  try {
    assert.throws(() => teamStorePath(dataDir, "../orders"), /not allowed/);
    assert.throws(() => teamStorePath(dataDir, "payments/../orders"), /not allowed/);
    assert.throws(() => openTeamStore({ team: "..", dataDir }), /not allowed/);
    const payments = openTeamStore({ team: "payments", dataDir });
    try {
      assert.throws(
        () =>
          payments.recordHandoff({
            issueUrl: "https://github.com/example/app/issues/3",
            sourceTeam: "orders",
            targetTeam: "catalog",
            status: "open",
          }),
        /this team/,
      );
    } finally {
      payments.close();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

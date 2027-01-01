import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { generateProduct } from "../src/generate.ts";
import { paidAttemptLaunchFromEnvironment } from "../src/model-policy.ts";
import "./fixture-browser-checkers.ts";

function control(tokens: { input: number; output: number }, extra: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "trio-model-launch-"));
  const database = join(dir, "usage.db");
  const db = new DatabaseSync(database);
  db.exec("create table part (data text)");
  db.prepare("insert into part(data) values (?)").run(JSON.stringify({ type: "step-finish", tokens }));
  db.close();
  writeFileSync(join(dir, "budget.json"), JSON.stringify({
    attemptCapUsd: 4,
    totalCapUsd: 42,
    previousSpendUsd: 20.571,
    inputPerMillion: 1.03,
    outputPerMillion: 3.3,
    database,
    baselineRow: 0,
    ...extra,
  }) + "\n");
  return dir;
}

test("paid attempt launch estimates cost from recorded tokens, refuses over the cap, and records the model reason", () => {
  const small = control({ input: 200_000, output: 20_000 });
  const huge = control({ input: 4_000_000, output: 400_000 });
  const saved = { ...process.env };
  try {
    process.env.TRIO_COST_CONTROL_DIR = small;
    process.env.TRIO_MODEL = "zai.glm-5";
    delete process.env.TRIO_PREVIOUS_MODEL;
    const allowed = paidAttemptLaunchFromEnvironment();
    assert.equal(allowed?.allowed, true, JSON.stringify(allowed));
    if (allowed?.allowed) {
      assert.equal(allowed.model, "global.zai.glm-5.3");
      assert.match(allowed.reason, /GLM 5\.3/);
    }

    process.env.TRIO_COST_CONTROL_DIR = huge;
    const refused = paidAttemptLaunchFromEnvironment();
    assert.equal(refused?.allowed, false, JSON.stringify(refused));
    assert.match(refused?.reason ?? "", /exceeds cap/);

    process.env.TRIO_COST_CONTROL_DIR = small;
    process.env.TRIO_PREVIOUS_MODEL = "global.zai.glm-5.3";
    process.env.TRIO_PREVIOUS_FAILURE_KIND = "model";
    const fallback = paidAttemptLaunchFromEnvironment();
    assert.equal(fallback?.allowed, true, JSON.stringify(fallback));
    if (fallback?.allowed) assert.equal(fallback.model, "global.moonshotai.kimi-k3");

    process.env.TRIO_SAME_PREMISE_FAILURES = "2";
    const stopped = paidAttemptLaunchFromEnvironment();
    assert.equal(stopped?.allowed, false, JSON.stringify(stopped));
    assert.match(stopped?.reason ?? "", /same premise/);

    delete process.env.TRIO_COST_CONTROL_DIR;
    assert.equal(paidAttemptLaunchFromEnvironment(), undefined);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(small, { recursive: true, force: true });
    rmSync(huge, { recursive: true, force: true });
  }
});

test("the builder launch path refuses a paid attempt over the estimated cap before any model call", async () => {
  const huge = control({ input: 4_000_000, output: 400_000 });
  const checkout = mkdtempSync(join(tmpdir(), "trio-model-launch-checkout-"));
  const saved = { ...process.env };
  let calls = 0;
  try {
    writeFileSync(join(checkout, "README.md"), "shop\n");
    process.env.TRIO_COST_CONTROL_DIR = huge;
    process.env.TRIO_MODEL = "zai.glm-5";
    process.env.TRIO_BUILDER_DRIVER = "tool-loop";
    delete process.env.TRIO_PREVIOUS_MODEL;
    const provider = {
      id: "bedrock" as const,
      modelId: "zai.glm-5",
      complete: async () => {
        calls += 1;
        throw new Error("Model calls are forbidden in this test.");
      },
      converseTools: async () => {
        calls += 1;
        throw new Error("Model calls are forbidden in this test.");
      },
    };
    const result = await generateProduct({ checkout, team: "team-a", title: "Add a lookup health service", provider });
    assert.equal(result.ok, false, result.detail);
    assert.match(result.detail, /exceeds cap/);
    assert.equal(calls, 0, result.detail);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(huge, { recursive: true, force: true });
    rmSync(checkout, { recursive: true, force: true });
  }
});

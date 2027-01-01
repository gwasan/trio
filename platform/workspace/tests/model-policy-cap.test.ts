import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { costCapReached } from "../../model-provider/src/cost-budget.ts";
import { MODEL_RATES, paidAttemptLaunchFromEnvironment } from "../src/model-policy.ts";
import { opencodeModel } from "../src/opencode-driver.ts";

const PINNED = "global.zai.glm-5.3";
const OVERRIDE = "global.moonshotai.kimi-k3";

type Tokens = { input: number; output: number; cache?: { read: number } };

function spend(dir: string, tokens: Tokens): void {
  const db = new DatabaseSync(join(dir, "usage.db"));
  try {
    db.exec("create table if not exists part (data text)");
    db.prepare("insert into part(data) values (?)").run(JSON.stringify({ type: "step-finish", tokens }));
  } finally {
    db.close();
  }
}

function attempt(run: (dir: string) => void, budget: Record<string, unknown> = {}): void {
  const dir = mkdtempSync(join(tmpdir(), "trio-attempt-cap-"));
  const saved = { ...process.env };
  try {
    writeFileSync(join(dir, "budget.json"), JSON.stringify({
      attemptCapUsd: 4,
      totalCapUsd: 42,
      previousSpendUsd: 0,
      inputPerMillion: 1.68,
      outputPerMillion: 5.28,
      database: join(dir, "usage.db"),
      baselineRow: 0,
      ...budget,
    }));
    process.env.TRIO_COST_CONTROL_DIR = dir;
    for (const key of ["TRIO_PREVIOUS_MODEL", "TRIO_PREVIOUS_FAILURE_KIND", "TRIO_SAME_PREMISE_FAILURES", "TRIO_OPENCODE_MODEL", "TRIO_PROVIDER"]) {
      delete process.env[key];
    }
    run(dir);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(dir, { recursive: true, force: true });
  }
}

function launch(expected: string): void {
  const result = paidAttemptLaunchFromEnvironment();
  assert.equal(result?.allowed, true, JSON.stringify(result));
  if (result?.allowed) assert.equal(result.model, expected);
}

function launchOverride(): void {
  process.env.TRIO_PREVIOUS_MODEL = PINNED;
  process.env.TRIO_PREVIOUS_FAILURE_KIND = "model";
  launch(OVERRIDE);
}

test("a Kimi K3 attempt continues past $4 and stops at $10 when the budget file still says 4", () => {
  attempt((dir) => {
    launchOverride();
    spend(dir, { input: 0, output: 300_000 });
    assert.equal(costCapReached(), false, "$4.50");
    spend(dir, { input: 0, output: 360_000 });
    assert.equal(costCapReached(), false, "$9.90");
    spend(dir, { input: 0, output: 10_000 });
    assert.equal(costCapReached(), true, "$10.05");
    assert.equal(existsSync(join(dir, "cap-reached.json")), true);
  });
});

test("a Kimi K3 attempt stops at the remaining total when that comes before $10", () => {
  attempt((dir) => {
    launchOverride();
    spend(dir, { input: 0, output: 300_000 });
    assert.equal(costCapReached(), false, "$4.50 of $6");
    spend(dir, { input: 0, output: 101_000 });
    assert.equal(costCapReached(), true, "$6.02 of $6");
  }, { previousSpendUsd: 36 });
});

test("a budget file cannot raise the total above $42", () => {
  attempt((dir) => {
    launchOverride();
    spend(dir, { input: 0, output: 401_000 });
    assert.equal(costCapReached(), true);
  }, { previousSpendUsd: 36, totalCapUsd: 100 });
});

test("a GLM 5.3 attempt stops at $4 even when the budget file allows more", () => {
  attempt((dir) => {
    launch(PINNED);
    spend(dir, { input: 0, output: 750_000 });
    assert.equal(costCapReached(), false, "$3.96");
    spend(dir, { input: 0, output: 10_000 });
    assert.equal(costCapReached(), true, "$4.01");
  }, { attemptCapUsd: 10 });
});

test("resolving the model again during an attempt keeps the model and does not reset its spend", () => {
  attempt((dir) => {
    launchOverride();
    spend(dir, { input: 0, output: 300_000 });
    assert.equal(opencodeModel(), "amazon-bedrock/" + OVERRIDE);
    spend(dir, { input: 0, output: 300_000 });
    assert.equal(opencodeModel(), "amazon-bedrock/" + OVERRIDE);
    assert.equal(costCapReached(), false, "$9.00");
    spend(dir, { input: 0, output: 70_000 });
    assert.equal(costCapReached(), true, "$10.05");
  });
});

test("tokens recorded before the attempt count toward the total and not toward its cap", () => {
  attempt((dir) => {
    spend(dir, { input: 2_200_000, output: 150_000 });
    launch(OVERRIDE);
    spend(dir, { input: 0, output: 300_000 });
    assert.equal(opencodeModel(), "amazon-bedrock/" + OVERRIDE);
    assert.equal(costCapReached(), false, "$4.50 in this attempt");
    spend(dir, { input: 0, output: 370_000 });
    assert.equal(costCapReached(), true, "$10.05 in this attempt");
  });
  attempt((dir) => {
    spend(dir, { input: 2_200_000, output: 150_000 });
    launch(OVERRIDE);
    spend(dir, { input: 0, output: 630_000 });
    assert.equal(costCapReached(), false, "$9.45 after $32.49 already spent");
    spend(dir, { input: 0, output: 10_000 });
    assert.equal(costCapReached(), true, "$9.60 after $32.49 already spent");
  }, { previousSpendUsd: 28 });
});

test("the selection record names the model, its cap and its rates", () => {
  attempt((dir) => {
    launchOverride();
    const record = JSON.parse(readFileSync(join(dir, "model-selection.json"), "utf8")) as Record<string, unknown>;
    assert.equal(record.model, OVERRIDE);
    assert.equal(record.attemptCapUsd, 10);
    assert.equal(record.totalCapUsd, 42);
    assert.equal(record.inputPerMillion, MODEL_RATES[OVERRIDE]?.inputPerMillion);
    assert.equal(record.outputPerMillion, MODEL_RATES[OVERRIDE]?.outputPerMillion);
    assert.match(String(record.reason), /Kimi K3/);
  });
});

test("Kimi K3 cache reads are charged at the published cache-read rate", () => {
  attempt((dir) => {
    launchOverride();
    spend(dir, { input: 0, output: 0, cache: { read: 30_000_000 } });
    assert.equal(costCapReached(), false, "$9.00");
    spend(dir, { input: 0, output: 0, cache: { read: 4_000_000 } });
    assert.equal(costCapReached(), true, "$10.20");
  });
});

test("without a recorded selection the budget file's own cap still applies", () => {
  attempt((dir) => {
    spend(dir, { input: 0, output: 750_000 });
    assert.equal(costCapReached(), false);
    spend(dir, { input: 0, output: 10_000 });
    assert.equal(costCapReached(), true);
  });
});

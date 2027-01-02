import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { generateProduct } from "../src/generate.ts";
import "./fixture-browser-checkers.ts";

test("an allowed launch that selects another model records and runs the selected id, then restores the configured id", async () => {
  const root = mkdtempSync(join(tmpdir(), "trio-selected-model-"));
  const saved = { ...process.env };
  try {
    const control = join(root, "control");
    const checkout = join(root, "checkout");
    const teamDir = join(root, "team");
    for (const dir of [control, checkout, teamDir]) mkdirSync(dir);
    writeFileSync(join(checkout, "README.md"), "shop\n");
    const database = join(control, "usage.db");
    const db = new DatabaseSync(database);
    db.exec("create table part (data text)");
    db.prepare("insert into part(data) values (?)").run(JSON.stringify({ type: "step-finish", tokens: { input: 200_000, output: 20_000 } }));
    db.close();
    writeFileSync(join(control, "budget.json"), JSON.stringify({
      attemptCapUsd: 4, totalCapUsd: 42, previousSpendUsd: 0, inputPerMillion: 1, outputPerMillion: 1, database, baselineRow: 0,
    }));
    const seen = join(root, "seen.txt");
    const binary = join(root, "opencode");
    writeFileSync(binary, "#!/bin/sh\nprintf '%s\\n' \"$TRIO_MODEL\" >> " + JSON.stringify(seen) + "\n");
    chmodSync(binary, 0o755);
    Object.assign(process.env, {
      TRIO_COST_CONTROL_DIR: control,
      TRIO_MODEL: "zai.glm-5",
      TRIO_PREVIOUS_MODEL: "zai.glm-5",
      TRIO_PREVIOUS_FAILURE_KIND: "model",
      TRIO_BUILDER_DRIVER: "opencode",
      TRIO_OPENCODE_BIN: binary,
      TRIO_PROVIDER: "openai-compatible",
      TRIO_BASE_URL: "http://127.0.0.1:9",
      TRIO_API_KEY: "stand-in",
    });
    delete process.env.TRIO_SAME_PREMISE_FAILURES;
    const provider = {
      id: "openai-compatible" as const,
      modelId: "zai.glm-5",
      complete: async () => { throw new Error("Model calls are forbidden in this test."); },
    };
    const result = await generateProduct({ checkout, team: "team-a", teamDir, title: "Add a lookup health service", provider });
    const recordPath = join(teamDir, "loop-health", "attempt-1.json");
    assert.equal(existsSync(recordPath), true, result.detail);
    const record = JSON.parse(readFileSync(recordPath, "utf8")) as { model?: string; modelReason?: string };
    assert.equal(record.model, "global.zai.glm-5.3");
    assert.match(record.modelReason ?? "", /GLM 5\.3 first because the recorded-token estimate \$0\.44 is under \$4/);
    assert.equal(readFileSync(seen, "utf8").split("\n")[0], "global.zai.glm-5.3");
    assert.equal(process.env.TRIO_MODEL, "zai.glm-5");
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true });
  }
});

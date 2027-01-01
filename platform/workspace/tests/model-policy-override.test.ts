import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { recordLoopHealthAttempt } from "../src/loop-health.ts";
import { GLM_53_MODEL, KIMI_K3_MODEL, paidAttemptLaunch } from "../src/model-policy.ts";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const heavyUsage = { steps: 40, input: 2_200_000, output: 150_000, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
const budget = {
  attemptCapUsd: 10,
  totalCapUsd: 42,
  previousSpendUsd: 0,
  inputPerMillion: 1.68,
  outputPerMillion: 5.28,
  database: "unused",
};

test("the override is chosen for one attempt and its reason reaches the loop-health record", () => {
  const launch = paidAttemptLaunch({ budget, recordedUsage: heavyUsage, configuredModel: GLM_53_MODEL });
  assert.equal(launch.allowed, true, launch.reason);
  if (!launch.allowed) return;
  assert.equal(launch.model, KIMI_K3_MODEL);
  const teamDir = mkdtempSync(join(tmpdir(), "trio-override-"));
  try {
    recordLoopHealthAttempt({ teamDir, attempt: 1, gateOk: true, output: "ok", model: launch.model, modelReason: launch.reason });
    const record = JSON.parse(readFileSync(join(teamDir, "loop-health", "attempt-1.json"), "utf8")) as {
      model: string;
      modelReason: string;
    };
    assert.equal(record.model, KIMI_K3_MODEL);
    assert.match(record.modelReason, /Kimi K3 fallback because GLM 5\.3 estimated \$4\.49 is not under \$4/);
  } finally {
    rmSync(teamDir, { recursive: true, force: true });
  }
});

test("no model configuration file names the override, and each names the pinned id", () => {
  for (const file of ["trio.config.yaml", "config/base.yaml", "template/app/trio.config.yaml"]) {
    const text = readFileSync(join(root, file), "utf8");
    assert.equal(text.includes("kimi"), false, file);
    assert.equal(text.includes(GLM_53_MODEL), true, file);
  }
});

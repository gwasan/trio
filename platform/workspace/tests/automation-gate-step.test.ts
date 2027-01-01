import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { gateSteps } from "../../../packages/cli/src/gate-steps.ts";

const script = join(import.meta.dirname, "../../gate/src/check-automation.ts");

function repo(automation: string, mergedAttempts: number): string {
  const root = mkdtempSync(join(tmpdir(), "trio-automation-"));
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
  writeFileSync(join(root, "trio.config.yaml"), "app: example\n" + automation);
  if (mergedAttempts > 0) {
    const dir = join(root, "loop-health");
    mkdirSync(dir, { recursive: true });
    for (let attempt = 1; attempt <= mergedAttempts; attempt += 1) {
      writeFileSync(join(dir, "attempt-" + String(attempt) + ".json"), JSON.stringify({
        trajectoryPath: "",
        attempt,
        costUsd: 0,
        tokens: null,
        gateResult: "pass",
        proofResult: "pass",
        humanCatches: [],
        outcome: "merged",
        recordedAt: "2027-01-01T00:00:00.000Z",
      }) + "\n");
    }
  }
  return root;
}

function run(root: string): { status: number | null; output: string } {
  const result = spawnSync(process.execPath, ["--experimental-strip-types", script], { cwd: root, encoding: "utf8" });
  return { status: result.status, output: String(result.stdout ?? "") + String(result.stderr ?? "") };
}

test("the automation gate step refuses factory automation at low trust and passes once loop health is factory", () => {
  assert.equal(gateSteps.some((step) => step.name === "automation" && step.args.includes("platform/gate/src/check-automation.ts")), true);
  const low = repo("automation:\n  autoMerge: true\n  multipleCandidates: true\n", 0);
  const factory = repo("automation:\n  autoMerge: true\n  multipleCandidates: true\n", 3);
  const plain = repo("", 0);
  try {
    const refused = run(low);
    assert.equal(refused.status, 1, refused.output);
    assert.match(refused.output, /autoMerge requires factory loop health \(current stage: low-trust\)/);
    assert.match(refused.output, /multipleCandidates requires high-trust loop health \(current stage: low-trust\)/);
    const passed = run(factory);
    assert.equal(passed.status, 0, passed.output);
    assert.match(passed.output, /automation: ok \(factory\)/);
    const none = run(plain);
    assert.equal(none.status, 0, none.output);
  } finally {
    rmSync(low, { recursive: true, force: true });
    rmSync(factory, { recursive: true, force: true });
    rmSync(plain, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { prepareMonorepoBaseline } from "../src/scaffold-prepare.ts";
import { recordedCheckout, recordedCommits, tagRecordedJourneySpecs } from "./recorded-baseline.ts";

const baseline = recordedCheckout(recordedCommits.prepared7, true);
const gitDir = spawnSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: baseline, encoding: "utf8" }).stdout.trim();
writeFileSync(join(gitDir, "trio-acceptance.json"), JSON.stringify({ ids: ["AC1"], browserRequired: true }) + "\n");
prepareMonorepoBaseline(baseline);
tagRecordedJourneySpecs(baseline);
for (const args of [["install", "--lockfile-only", "--prefer-offline"], ["install", "--frozen-lockfile", "--prefer-offline"]]) {
  const installed = spawnSync("pnpm", args, { cwd: baseline, encoding: "utf8", timeout: 180000 });
  if (installed.status !== 0) throw new Error(String(installed.stdout) + String(installed.stderr));
}
spawnSync("git", ["add", "-A"], { cwd: baseline });
spawnSync("git", ["-c", "user.name=trio-test", "-c", "user.email=trio-test@localhost", "commit", "-q", "--allow-empty", "-m", "Prepare recorded baseline"], { cwd: baseline });
const script = fileURLToPath(new URL("../../../scripts/rehearse-scripted-builder.ts", import.meta.url));

test("scripted builder delivers, gates, merges and records desktop and mobile proof without model calls", {
  timeout: 1200000,
}, () => {
  const args = ["--experimental-strip-types", script, baseline];
  if (process.env.TRIO_SCRIPTED_EVIDENCE) args.push(process.env.TRIO_SCRIPTED_EVIDENCE);
  const result = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 1200000, maxBuffer: 64 * 1024 * 1024, env: process.env });
  const output = String(result.stdout ?? "") + String(result.stderr ?? "");
  console.log(output);
  assert.equal(result.status, 0, output);
  assert.match(output, /Scripted builder rehearsal passed/);
});

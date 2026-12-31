import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const baseline = process.env.TRIO_REPLAY_BASELINE ?? "/workspace/trio-v052-work/e2e-single/premise/prepared7";
const script = fileURLToPath(new URL("../../../scripts/rehearse-scripted-builder.ts", import.meta.url));

test("scripted builder delivers, gates, merges and records desktop and mobile proof without model calls", {
  skip: existsSync(baseline) ? false : "Set TRIO_REPLAY_BASELINE to a prepared product monorepo.",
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

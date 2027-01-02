import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

import { productGateScript } from "../platform/workspace/src/product-gate.ts";
import { prepareMonorepoBaseline } from "../platform/workspace/src/scaffold-prepare.ts";
import { tagRecordedJourneySpecs } from "../platform/workspace/tests/recorded-baseline.ts";
import { applyReplay, cloneBaseline, command, commitChanges, fixtureDir, removeClone } from "./replay-builder.ts";

export function replayFourthBuilder(baseline: string): { status: number; out: string } {
  const name = "fourth-8c914bb";
  const metadata = JSON.parse(readFileSync(join(fixtureDir, name + ".json"), "utf8")) as { expectedFailures: string[]; mustNotReport: string[] };
  const dir = cloneBaseline(baseline);
  try {
    prepareMonorepoBaseline(dir);
    command(dir, "git", ["checkout", "-q", "HEAD", "--", "apps/truecontact-web/tests/home.spec.ts"]);
    writeFileSync(join(dir, "scripts/trio-product-gate.mjs"), productGateScript("nextjs"));
    command(dir, "pnpm", ["install", "--lockfile-only", "--prefer-offline"]);
    const head = commitChanges(dir, "Prepare current gate for recorded fourth attempt");
    command(dir, "git", ["update-ref", "refs/remotes/origin/main", head]);
    applyReplay(dir, name);
    tagRecordedJourneySpecs(dir);
    command(dir, "pnpm", ["install", "--frozen-lockfile", "--prefer-offline"]);
    const env: NodeJS.ProcessEnv = { ...process.env, CI: "", TURBO_CONCURRENCY: "2", TURBO_UI: "false", COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" };
    delete env.NODE_PATH;
    delete env.NODE_ENV;
    const ran = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], { cwd: dir, encoding: "utf8", timeout: 300000, maxBuffer: 64 * 1024 * 1024, env });
    const result = { status: ran.status ?? 1, out: String(ran.stdout ?? "") + String(ran.stderr ?? "") };
    assert.notEqual(result.status, 0, result.out);
    for (const expected of metadata.expectedFailures) assert.ok(result.out.includes(expected), "Missing " + expected + ": " + result.out);
    for (const forbidden of metadata.mustNotReport) assert.equal(result.out.includes(forbidden), false, result.out);
    assert.equal(result.out.includes("is not defined"), false, result.out);
    return result;
  } finally {
    removeClone(dir);
  }
}

if (process.argv[1] !== undefined && process.argv[1] === fileURLToPath(import.meta.url)) {
  const baseline = process.argv[2] ?? process.env.TRIO_REPLAY_BASELINE;
  if (!baseline) throw new Error("Usage: replay-fourth-builder.ts <product-baseline> [output.json]");
  const result = replayFourthBuilder(baseline);
  console.log(result.out);
  console.log("fourth-8c914bb replay: ok (model calls: 0)");
  if (process.argv[3]) writeFileSync(join(dirname(process.argv[3]), process.argv[3].split("/").pop() ?? "replay.json"), JSON.stringify({ modelCalls: 0, ...result }, null, 2));
}

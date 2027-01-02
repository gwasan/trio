import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

import { productGateScript } from "../platform/workspace/src/product-gate.ts";
import { prepareMonorepoBaseline } from "../platform/workspace/src/scaffold-prepare.ts";
import { deliveryStampProblem, readGateStamp } from "../platform/workspace/src/gate-stamp.ts";
import { tagRecordedJourneySpecs } from "../platform/workspace/tests/recorded-baseline.ts";
import { applyReplay, cloneBaseline, command, commitChanges, fixtureDir, removeClone } from "./replay-builder.ts";

export function sixthBuilderEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, CI: "", TURBO_CONCURRENCY: "2", TURBO_UI: "false", COREPACK_ENABLE_DOWNLOAD_PROMPT: "0", TRIO_TEAMS: "truecontact", TRIO_TEAM: "truecontact" };
  delete env.NODE_PATH;
  delete env.NODE_ENV;
  delete env.TRIO_EVALUATOR;
  return env;
}

export function createSixthBaseline(baseline: string): string {
  const hasOriginal = command(baseline, "git", ["cat-file", "-e", "094cc77b9d14a48864c3bb4f06fb809795c377b0^{commit}"], true).status === 0;
  const dir = cloneBaseline(baseline, hasOriginal ? "094cc77b9d14a48864c3bb4f06fb809795c377b0" : "HEAD");
  try {
    prepareMonorepoBaseline(dir);
    tagRecordedJourneySpecs(dir);
    writeFileSync(join(dir, "scripts/trio-product-gate.mjs"), productGateScript("nextjs"));
    command(dir, "pnpm", ["install", "--lockfile-only", "--prefer-offline"]);
    command(dir, "pnpm", ["install", "--frozen-lockfile", "--prefer-offline"]);
    const head = commitChanges(dir, "Prepare current gate for recorded sixth attempt");
    command(dir, "git", ["update-ref", "refs/remotes/origin/main", head]);
    return dir;
  } catch (error) {
    removeClone(dir);
    throw error;
  }
}

export function checkSixthBuilder(dir: string): { status: number; out: string; lintStatus: number; lint: { line: number; column: number; ruleId: string | null; message: string }[] } {
  const name = "sixth-094cc77";
  const metadata = JSON.parse(readFileSync(join(fixtureDir, name + ".json"), "utf8")) as { expectedFailures: string[] };
  const web = join(dir, "apps/truecontact-web");
  const lintRun = spawnSync(join(web, "node_modules/.bin/eslint"), ["tests/home.spec.ts", "--format", "json", "--max-warnings", "0"], { cwd: web, encoding: "utf8", timeout: 120000, maxBuffer: 16 * 1024 * 1024, env: sixthBuilderEnv() });
  let lint: { line: number; column: number; ruleId: string | null; message: string }[];
  try {
    const parsed = JSON.parse(String(lintRun.stdout)) as { messages: typeof lint }[];
    lint = parsed.flatMap((file) => file.messages);
  } catch {
    throw new Error("ESLint did not return a report: " + String(lintRun.stdout) + String(lintRun.stderr));
  }
  assert.notEqual(lintRun.status, 0);
  const lines = readFileSync(join(web, "tests/home.spec.ts"), "utf8").split(String.fromCharCode(10));
  assert.ok(String(lines[23]).includes('test("home page shows API health status"'));
  assert.ok(String(lines[27]).includes('page.locator(".statusIndicator")'));
  assert.ok(lint.some((message) => message.line === 28 && message.ruleId === "playwright/no-raw-locators"), JSON.stringify(lint));

  const ran = spawnSync("pnpm", ["run", "gate"], { cwd: dir, encoding: "utf8", timeout: 600000, maxBuffer: 64 * 1024 * 1024, env: sixthBuilderEnv() });
  const out = String(ran.stdout ?? "") + String(ran.stderr ?? "");
  assert.notEqual(ran.status, 0, out);
  for (const expected of metadata.expectedFailures) assert.ok(out.includes(expected), "Missing " + expected + ": " + out.slice(-12000));
  assert.equal(out.includes("is not defined"), false, out);
  assert.equal(readGateStamp(dir), "");
  assert.ok(deliveryStampProblem(dir));
  return { status: ran.status ?? 1, out, lintStatus: lintRun.status ?? 1, lint };
}

export function replaySixthBuilder(baseline: string) {
  const dir = createSixthBaseline(baseline);
  try {
    applyReplay(dir, "sixth-094cc77");
    return checkSixthBuilder(dir);
  } finally {
    removeClone(dir);
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const baseline = process.argv[2] ?? process.env.TRIO_REPLAY_BASELINE;
  if (!baseline) throw new Error("Usage: replay-sixth-builder.ts <product-baseline> [output.json]");
  const result = replaySixthBuilder(baseline);
  if (process.argv[3]) writeFileSync(resolve(process.argv[3]), JSON.stringify({ modelCalls: 0, ...result }, null, 2));
  console.log(JSON.stringify(result.lint, null, 2));
  console.log("sixth-094cc77 replay: ok (model calls: 0)");
}

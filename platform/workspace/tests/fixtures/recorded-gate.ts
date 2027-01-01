import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { productGateScript } from "../../src/product-gate.ts";
import { prepareMonorepoBaseline } from "../../src/scaffold-prepare.ts";
import { recordedCheckout, recordedCommits, tagRecordedJourneySpecs } from "../recorded-baseline.ts";

export const recordedBaseline = recordedCheckout(recordedCommits.prepared8, true);

export function command(dir: string, name: string, args: string[]): void {
  const result = spawnSync(name, args, {
    cwd: dir,
    encoding: "utf8",
    timeout: 180000,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" },
  });
  assert.equal(result.status, 0, [name, ...args, String(result.stdout ?? ""), String(result.stderr ?? "")].join(" "));
}

export function createRecordedCheckout(baseline = recordedBaseline): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "trio-recorded-gate-"));
  command(dir, "git", ["clone", "-q", baseline, "."]);
  prepareMonorepoBaseline(dir);
  command(dir, "git", ["checkout", "-q", "HEAD", "--", "apps/truecontact-web/tests/home.spec.ts"]);
  writeFileSync(join(dir, "scripts/trio-product-gate.mjs"), productGateScript("nextjs"));
  command(dir, "pnpm", ["install", "--lockfile-only", "--prefer-offline"]);
  command(dir, "git", ["add", "-A"]);
  command(dir, "git", ["-c", "user.name=trio-test", "-c", "user.email=trio-test@localhost", "commit", "-q", "--allow-empty", "-m", "Prepare current gate"]);
  command(dir, "git", ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  command(dir, "git", ["apply", "--3way", "--whitespace=nowarn", "--exclude=.trio/charter.json", join(here, "builder-replays/fourth-8c914bb.patch")]);
  tagRecordedJourneySpecs(dir);
  command(dir, "pnpm", ["install", "--frozen-lockfile", "--prefer-offline"]);
  return dir;
}

export function runBuilderGate(dir: string, extra: NodeJS.ProcessEnv = {}): { status: number | null; out: string } {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TURBO_UI: "false",
    TURBO_CONCURRENCY: "2",
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    TRIO_TEAMS: "truecontact",
    TRIO_TEAM: "truecontact",
    CI: "",
    ...extra,
  };
  delete env.NODE_ENV;
  if (!("NODE_PATH" in extra)) delete env.NODE_PATH;
  const result = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 300000,
    maxBuffer: 64 * 1024 * 1024,
    env,
  });
  return { status: result.status, out: String(result.stdout ?? "") + String(result.stderr ?? "") };
}

export function failures(out: string): string {
  const lines = out.split(String.fromCharCode(10)).filter((line) => line.includes("Fix:") || line.includes("Error"));
  return lines.length > 0 ? lines.join(String.fromCharCode(10)).slice(0, 6000) : out.slice(-4000);
}

export const dockerFixture = ["FROM node:22-alpine", "USER node", "HEALTHCHECK CMD node -e 0", 'CMD ["node", "server.mjs"]', ""].join(String.fromCharCode(10));

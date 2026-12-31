import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { productGateScript } from "../src/product-gate.ts";

const baseline = process.env.TRIO_GATE_BASELINE ?? "/workspace/trio-v052-work/e2e-single/premise/prepared8";
const installed = "/workspace/trio-v052-work/e2e-single/final-run/diagnosis-shell-4/checkout";
const patch = new URL("./fixtures/builder-replays/fourth-8c914bb.patch", import.meta.url);

function git(dir: string, ...args: string[]) {
  return spawnSync("git", args, { cwd: dir, encoding: "utf8" });
}

test("rendered navigation built from a list passes the gate on the recorded fourth attempt", {
  skip: existsSync(baseline) && existsSync(join(installed, "node_modules")) ? false : "Needs the 8c914bb baseline and the recorded checkout dependencies.",
  timeout: 600000,
}, () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "trio-rendered-nav-"));
  try {
    assert.equal(spawnSync("git", ["clone", "-q", baseline, dir]).status, 0);
    const applied = git(dir, "apply", "--whitespace=nowarn", new URL(patch).pathname);
    assert.equal(applied.status, 0, applied.stderr);
    const nav = readFileSync(join(dir, "apps/truecontact-web/app/components/navigation.tsx"), "utf8");
    assert.match(nav, /href=\{item\.href\}/);
    writeFileSync(join(dir, "scripts/trio-product-gate.mjs"), productGateScript("nextjs"));
    git(dir, "add", "scripts/trio-product-gate.mjs");
    git(dir, "-c", "user.name=trio-test", "-c", "user.email=trio-test@localhost", "commit", "-q", "-m", "Install the current gate");
    git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
    const installedDeps = spawnSync("pnpm", ["install", "--frozen-lockfile", "--offline"], { cwd: dir, encoding: "utf8", env: { ...process.env, COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" } });
    assert.equal(installedDeps.status, 0, String(installedDeps.stdout) + String(installedDeps.stderr));
    const env: NodeJS.ProcessEnv = { ...process.env, TURBO_UI: "false", TURBO_CONCURRENCY: "2", COREPACK_ENABLE_DOWNLOAD_PROMPT: "0", TRIO_TEAMS: "truecontact", TRIO_TEAM: "truecontact" };
    delete env.NODE_ENV;
    const gate = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], { cwd: dir, encoding: "utf8", timeout: 500000, maxBuffer: 64 * 1024 * 1024, env });
    const out = String(gate.stdout ?? "") + String(gate.stderr ?? "");
    assert.equal(out.includes("does not link to these pages"), false, out.slice(-4000));
    assert.equal(out.includes("does not link to:"), false, out.slice(-4000));
    assert.match(out, /trio-product-gate: booted|browser errors|axe-core/, "gate stopped before the rendered checks: " + out.slice(-3000));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

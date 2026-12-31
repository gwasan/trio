import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { ensureTurboPassThroughEnv, prepareMonorepoBaseline } from "../src/scaffold-prepare.ts";

const baseline = process.env.TRIO_REPLAY_BASELINE ?? "/workspace/trio-v052-work/e2e-single/premise/prepared7";
const turboBinary = process.env.TRIO_TURBO_BINARY ?? "/workspace/trio-v052-work/e2e-single/premise/prepared6/node_modules/.bin/turbo";
const recordedFailure = "/workspace/trio-v052-work/e2e-single/final-run/diagnosis-shell-3/gate-output.txt";

function git(dir: string, ...args: string[]) {
  return spawnSync("git", args, { cwd: dir, encoding: "utf8" });
}

function probe(dir: string): Record<string, string | null> {
  const env: NodeJS.ProcessEnv = { ...process.env, TURBO_UI: "false", TURBO_TELEMETRY_DISABLED: "1", PLAYWRIGHT_BROWSERS_PATH: "/ms-playwright", npm_config_store_dir: "/probe/store", npm_config_verify_deps_before_run: "false", pnpm_config_verify_deps_before_run: "false" };
  delete env.NODE_ENV;
  const result = spawnSync(turboBinary, ["run", "probe-env", "--force"], { cwd: dir, encoding: "utf8", env, timeout: 120000 });
  const output = String(result.stdout ?? "") + String(result.stderr ?? "");
  const line = output.split(String.fromCharCode(10)).find((item) => item.includes("ENVPROBE"));
  assert.ok(line, output);
  return JSON.parse(line.slice(line.indexOf("ENVPROBE") + "ENVPROBE".length)) as Record<string, string | null>;
}

function workspace(): string {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "trio-pass-through-"));
  mkdirSync(join(dir, "apps/web"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "monorepo", private: true, packageManager: "pnpm@11.25.0" }));
  writeFileSync(join(dir, "pnpm-workspace.yaml"), "packages:" + String.fromCharCode(10) + "  - apps/*" + String.fromCharCode(10));
  writeFileSync(join(dir, "turbo.json"), readFileSync(join(baseline, "turbo.json")));
  writeFileSync(join(dir, "apps/web/package.json"), JSON.stringify({ name: "web", version: "0.1.0", scripts: { "probe-env": "node probe.cjs" } }));
  writeFileSync(join(dir, "apps/web/probe.cjs"), "console.log('ENVPROBE' + JSON.stringify({ PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? null, npm_config_store_dir: process.env.npm_config_store_dir ?? null, HOME: process.env.HOME ?? null }));" + String.fromCharCode(10));
  const turbo = JSON.parse(readFileSync(join(dir, "turbo.json"), "utf8")) as { tasks: Record<string, unknown> };
  turbo.tasks["probe-env"] = { cache: false };
  writeFileSync(join(dir, "turbo.json"), JSON.stringify(turbo, null, 2));
  git(dir, "init", "-q");
  return dir;
}

test("prepare lets Turborepo pass the container browser path that the recorded pre-run failure lost", {
  skip: existsSync(baseline) && existsSync(turboBinary) ? false : "Needs the prepared baseline and a Turborepo binary.",
}, () => {
  if (existsSync(recordedFailure)) {
    assert.match(readFileSync(recordedFailure, "utf8"), /Executable doesn't exist at \/tmp\/\.cache\/ms-playwright\/chromium_headless_shell/);
  }
  const dir = workspace();
  try {
    const before = probe(dir);
    assert.equal(before.PLAYWRIGHT_BROWSERS_PATH, null, "recorded turbo.json should drop PLAYWRIGHT_BROWSERS_PATH");
    assert.equal(before.npm_config_store_dir, null);
    assert.ok(before.HOME, "HOME already passes through Turborepo");
    assert.deepEqual(ensureTurboPassThroughEnv(dir), ["turbo.json"]);
    const after = probe(dir);
    assert.equal(after.PLAYWRIGHT_BROWSERS_PATH, "/ms-playwright");
    assert.equal(after.npm_config_store_dir, "/probe/store");
    assert.deepEqual(ensureTurboPassThroughEnv(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prepare adds the toolchain pass-through list and keeps existing entries", {
  skip: existsSync(baseline) ? false : "Needs the prepared baseline.",
}, () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "trio-pass-through-prepare-"));
  try {
    spawnSync("git", ["clone", "-q", baseline, dir]);
    const turboPath = join(dir, "turbo.json");
    const turbo = JSON.parse(readFileSync(turboPath, "utf8")) as Record<string, unknown>;
    turbo.globalPassThroughEnv = ["CUSTOM_EXISTING"];
    writeFileSync(turboPath, JSON.stringify(turbo, null, 2));
    prepareMonorepoBaseline(dir);
    const prepared = JSON.parse(readFileSync(turboPath, "utf8")) as { globalPassThroughEnv: string[] };
    assert.equal(prepared.globalPassThroughEnv[0], "CUSTOM_EXISTING");
    for (const name of ["PLAYWRIGHT_BROWSERS_PATH", "CI", "HOME", "npm_config_store_dir", "npm_config_cache"]) {
      assert.ok(prepared.globalPassThroughEnv.includes(name), name);
    }
    const again = prepareMonorepoBaseline(dir);
    assert.equal(again.includes("turbo.json"), false, again.join(", "));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

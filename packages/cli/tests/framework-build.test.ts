import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { createTempDir, deleteTempDir } from "../../../platform/gate/src/temp-dir.ts";
import { addTeam } from "../src/add-team.ts";
import { createApp } from "../src/new-app.ts";
import { trioRootFrom } from "../src/version.ts";

function run(
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): { status: number | null; output: string } {
  const result = spawnSync(command, [...args], {
    cwd,
    encoding: "utf8",
    env: { ...env, CI: "true" },
    timeout: 300_000,
    maxBuffer: 20 * 1024 * 1024,
  });
  return { status: result.status, output: `${result.stdout ?? ""}\n${result.stderr ?? ""}` };
}

function pinnedRefEnv(mirror: string): NodeJS.ProcessEnv {
  const trio = trioRootFrom(import.meta.url);
  const version = (JSON.parse(readFileSync(join(trio, "package.json"), "utf8")) as { version: string }).version;
  const repo = join(mirror, "repo.git");
  execFileSync("git", ["clone", "--bare", "--shared", trio, repo], { stdio: "pipe" });
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: trio, encoding: "utf8" }).trim();
  execFileSync("git", ["--git-dir", repo, "tag", "--force", `v${version}`, sha], { stdio: "pipe" });
  return {
    ...process.env,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${repo}.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/gwasan/trio.git",
  };
}

test("a fresh app installs trio and the scaffolds build", { timeout: 600_000 }, () => {
  const dir = createTempDir("trio-framework-build-");
  const mirror = createTempDir("trio-pin-");
  try {
    assert.equal(createApp(dir), 0);
    assert.equal(addTeam("payments", dir, "nextjs"), 0);
    assert.equal(addTeam("billing", dir, "nestjs"), 0);
    assert.match(readFileSync(join(dir, "pnpm-workspace.yaml"), "utf8"), /allowBuilds:\n {2}trio: true/);
    assert.match(readFileSync(join(dir, "package.json"), "utf8"), /github:gwasan\/trio#v0\.2\.0/);
    const install = run("pnpm", ["install"], dir, pinnedRefEnv(mirror));
    assert.equal(install.status, 0, install.output);
    assert.equal(install.output.includes("ERR_PNPM_IGNORED_BUILDS"), false);
    const next = run("pnpm", ["exec", "next", "build"], join(dir, "apps/payments/web"));
    assert.equal(next.status, 0, next.output);
    const nest = run("pnpm", ["exec", "nest", "build"], join(dir, "apps/billing/api"));
    assert.equal(nest.status, 0, nest.output);
  } finally {
    deleteTempDir(dir);
    deleteTempDir(mirror);
  }
});

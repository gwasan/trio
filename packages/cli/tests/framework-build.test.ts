import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { createTempDir, deleteTempDir } from "../../../platform/gate/src/temp-dir.ts";
import { addTeam } from "../src/add-team.ts";
import { tarballPackageVersion } from "../src/gate-pack.ts";
import { createApp } from "../src/new-app.ts";
import { trioRootFrom, trioVersion } from "../src/version.ts";

const trio = trioRootFrom(import.meta.url);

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

test("a fresh app installs trio and the scaffolds build", { timeout: 600_000 }, () => {
  const dir = createTempDir("trio-framework-build-");
  const previous = process.env.TRIO_GATE_PACK;
  process.env.TRIO_GATE_PACK = "1";
  try {
    assert.equal(createApp(dir), 0);
    assert.equal(addTeam("payments", dir, "nextjs"), 0);
    assert.equal(addTeam("billing", dir, "nestjs"), 0);
    assert.match(readFileSync(join(dir, "pnpm-workspace.yaml"), "utf8"), /allowBuilds:\n {2}trio: true/);
    const version = trioVersion(trio);
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { dependencies: Record<string, string> };
    assert.equal(pkg.dependencies.trio?.startsWith("file:"), true, pkg.dependencies.trio);
    assert.equal(tarballPackageVersion(pkg.dependencies.trio ?? ""), version);
    // add team records the scaffold dependencies, so CI's frozen install matches.
    const install = run("pnpm", ["install", "--frozen-lockfile"], dir);
    assert.equal(install.status, 0, install.output);
    assert.equal(install.output.includes("ERR_PNPM_IGNORED_BUILDS"), false);
    assert.equal(install.output.includes("Could not resolve"), false);
    const next = run("pnpm", ["exec", "next", "build"], join(dir, "apps/payments/web"));
    assert.equal(next.status, 0, next.output);
    const nest = run("pnpm", ["exec", "nest", "build"], join(dir, "apps/billing/api"));
    assert.equal(nest.status, 0, nest.output);
  } finally {
    if (previous === undefined) delete process.env.TRIO_GATE_PACK;
    else process.env.TRIO_GATE_PACK = previous;
    deleteTempDir(dir);
  }
});

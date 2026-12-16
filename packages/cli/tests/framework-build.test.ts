import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { createTempDir, deleteTempDir } from "../../../platform/gate/src/temp-dir.ts";
import { addTeam } from "../src/add-team.ts";
import { createApp } from "../src/new-app.ts";

function run(command: string, args: readonly string[], cwd: string): { status: number | null; output: string } {
  const result = spawnSync(command, [...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, CI: "true" },
    timeout: 300_000,
    maxBuffer: 20 * 1024 * 1024,
  });
  return { status: result.status, output: `${result.stdout ?? ""}\n${result.stderr ?? ""}` };
}

test("a fresh app installs trio and the scaffolds build", { timeout: 600_000 }, () => {
  const dir = createTempDir("trio-framework-build-");
  try {
    assert.equal(createApp(dir), 0);
    assert.equal(addTeam("payments", dir, "nextjs"), 0);
    assert.equal(addTeam("billing", dir, "nestjs"), 0);
    assert.match(readFileSync(join(dir, "pnpm-workspace.yaml"), "utf8"), /allowBuilds:\n {2}trio: true/);
    assert.match(readFileSync(join(dir, "package.json"), "utf8"), /github:gwasan\/trio#v/);
    const install = run("pnpm", ["install"], dir);
    assert.equal(install.status, 0, install.output);
    assert.equal(install.output.includes("ERR_PNPM_IGNORED_BUILDS"), false);
    const next = run("pnpm", ["exec", "next", "build"], join(dir, "apps/payments/web"));
    assert.equal(next.status, 0, next.output);
    const nest = run("pnpm", ["exec", "nest", "build"], join(dir, "apps/billing/api"));
    assert.equal(nest.status, 0, nest.output);
  } finally {
    deleteTempDir(dir);
  }
});

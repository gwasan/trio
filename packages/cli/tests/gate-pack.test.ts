import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { createTempDir, deleteTempDir } from "../../../platform/gate/src/temp-dir.ts";
import { addTeam } from "../src/add-team.ts";
import { createApp } from "../src/new-app.ts";
import { trioRootFrom, trioVersion } from "../src/version.ts";

const trio = trioRootFrom(import.meta.url);
const unpublished = "9.9.9";
process.env.TRIO_GATE_PACK = "1";

function tarballVersion(spec: string): string {
  const file = spec.startsWith("file:") ? spec.slice("file:".length) : spec;
  const text = execFileSync("tar", ["-xOzf", file, "package/package.json"], { encoding: "utf8" });
  return (JSON.parse(text) as { version: string }).version;
}

function dependency(dir: string): string {
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
    dependencies: Record<string, string>;
  };
  return pkg.dependencies.trio ?? "";
}

test("the gate packs this commit and does not pin a github tag", () => {
  const dir = createTempDir("trio-gate-pack-");
  try {
    assert.equal(createApp(dir), 0);
    const spec = dependency(dir);
    assert.equal(spec.startsWith("file:"), true, spec);
    assert.equal(spec.includes("github:gwasan/trio"), false, spec);
    assert.equal(tarballVersion(spec), trioVersion(trio));
  } finally {
    deleteTempDir(dir);
  }
});

test("a user app still pins github:gwasan/trio at the package version", () => {
  const dir = createTempDir("trio-user-pin-");
  const env = { ...process.env };
  delete env.TRIO_GATE_PACK;
  try {
    assert.equal(createApp(dir, env), 0);
    assert.equal(dependency(dir), `github:gwasan/trio#v${trioVersion(trio)}`);
  } finally {
    deleteTempDir(dir);
  }
});

test("an unpublished version still records team dependencies from the commit tarball", { timeout: 600_000 }, () => {
  const dir = createTempDir("trio-unpublished-");
  try {
    assert.equal(createApp(dir), 0);
    const pkgPath = join(dir, "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { dependencies: Record<string, string> };
    pkg.dependencies.trio = `github:gwasan/trio#v${unpublished}`;
    writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
    assert.equal(addTeam("payments", dir, { web: "nextjs", api: "nestjs" }), 0);
    const spec = dependency(dir);
    assert.equal(spec.startsWith("file:"), true, spec);
    assert.equal(tarballVersion(spec), trioVersion(trio));
    const install = spawnSync("pnpm", ["install", "--frozen-lockfile"], {
      cwd: dir,
      encoding: "utf8",
      env: process.env,
      timeout: 300_000,
      maxBuffer: 20 * 1024 * 1024,
    });
    const output = `${install.stdout ?? ""}\n${install.stderr ?? ""}`;
    assert.equal(install.status, 0, output);
    assert.equal(output.includes("Could not resolve"), false, output);
    const installed = JSON.parse(readFileSync(join(dir, "node_modules/trio/package.json"), "utf8")) as {
      version: string;
    };
    assert.equal(installed.version, trioVersion(trio));
    assert.notEqual(installed.version, unpublished);
  } finally {
    deleteTempDir(dir);
  }
});

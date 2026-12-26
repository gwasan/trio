import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { withSharedPnpmStore } from "../src/pnpm-store.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";

test("wrapping the shared pnpm store twice still runs the real pnpm", () => {
  const once = withSharedPnpmStore(process.env);
  const twice = withSharedPnpmStore(once);
  const shim = readFileSync(join(tmpdir(), "trio-pnpm-store-shim", "pnpm"), "utf8");
  const real = readFileSync(join(tmpdir(), "trio-pnpm-store-shim", "pnpm.real"), "utf8").trim();
  assert.equal(real.includes("trio-pnpm-store-shim"), false, real);
  assert.equal(shim.includes(real), true, shim);
  const version = spawnSync("pnpm", ["--version"], { encoding: "utf8", env: twice, timeout: 30_000 });
  assert.equal(version.status, 0, `${version.stdout}\n${version.stderr}`);
  assert.match(version.stdout, /^\d+\.\d+\.\d+/);
  const dir = createTempDir("trio-store-pack-");
  try {
    const packed = spawnSync("pnpm", ["pack", "--pack-destination", dir], {
      cwd: process.cwd(),
      encoding: "utf8",
      env: twice,
      timeout: 180_000,
    });
    assert.equal(packed.status, 0, `${packed.stdout}\n${packed.stderr}`);
    const execed = spawnSync("pnpm", ["exec", "node", "-e", "process.stdout.write('ok')"], {
      encoding: "utf8",
      env: twice,
      timeout: 30_000,
    });
    assert.equal(execed.status, 0, `${execed.stdout}\n${execed.stderr}`);
    assert.equal(execed.stdout, "ok");
  } finally {
    deleteTempDir(dir);
  }
});

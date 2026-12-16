import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const runner = fileURLToPath(new URL("../../scripts/run-tests.mjs", import.meta.url));

test("the spike test script runs each file under the hard timeout", () => {
  const pkg = JSON.parse(readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8")) as {
    scripts: { test: string };
  };
  assert.match(pkg.scripts.test, /scripts\/run-tests\.mjs/);
});

test("a stuck test file is killed and the runner exits non-zero", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "trio-hang-"));
  try {
    const file = path.join(dir, "hang.test.js");
    writeFileSync(file, "while (true) {}\n", "utf8");
    const started = Date.now();
    const result = spawnSync(process.execPath, [runner, file], {
      encoding: "utf8",
      env: { ...process.env, SPIKE_TEST_TIMEOUT_MS: "400" },
      timeout: 8_000,
    });
    const elapsed = Date.now() - started;
    assert.equal(result.error, undefined, result.error?.message);
    assert.notEqual(result.status, 0, result.stderr);
    assert.ok(elapsed < 5_000, `runner took ${elapsed}ms`);
    const spawned = /spawned (\d+)/.exec(result.stderr ?? "");
    assert.ok(spawned, result.stderr);
    const pid = Number(spawned[1]);
    assert.equal(alive(pid), false, `child ${pid} is still running`);
    assert.equal(alive(-pid), false, `group ${pid} is still running`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

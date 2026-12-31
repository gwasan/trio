import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { preserveFastForwardHistory } from "../src/delivery.ts";

function git(dir: string, args: readonly string[]): { ok: boolean; out: string } {
  const result = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  return { ok: result.status === 0, out: (result.stdout ?? "") + (result.stderr ?? "") };
}

test("amending a published branch fails push until preserveFastForwardHistory re-parents onto origin", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-ff-"));
  try {
    const remote = join(root, "remote.git");
    const work = join(root, "work");
    assert.equal(spawnSync("git", ["init", "--bare", "-q", remote]).status, 0);
    assert.equal(spawnSync("git", ["clone", "-q", remote, work]).status, 0);
    assert.equal(git(work, ["config", "user.name", "Test"]).ok, true);
    assert.equal(git(work, ["config", "user.email", "test@example.com"]).ok, true);
    assert.equal(git(work, ["checkout", "-b", "main"]).ok, true);
    writeFileSync(join(work, "app.txt"), "baseline\n");
    assert.equal(git(work, ["add", "."]).ok, true);
    assert.equal(git(work, ["commit", "-q", "-m", "baseline"]).ok, true);
    assert.equal(git(work, ["push", "-q", "-u", "origin", "main"]).ok, true);

    const branch = "trio/team/abc123";
    assert.equal(git(work, ["checkout", "-b", branch]).ok, true);
    writeFileSync(join(work, "app.txt"), "first attempt\n");
    assert.equal(git(work, ["add", "."]).ok, true);
    assert.equal(git(work, ["commit", "-q", "-m", "first attempt"]).ok, true);
    assert.equal(git(work, ["push", "-q", "-u", "origin", branch]).ok, true);

    writeFileSync(join(work, "app.txt"), "amended rerun with AC1\n");
    assert.equal(git(work, ["add", "."]).ok, true);
    assert.equal(git(work, ["commit", "-q", "--amend", "--no-edit"]).ok, true);
    const treeBefore = git(work, ["rev-parse", "HEAD^{tree}"]).out.trim();

    const rejected = git(work, ["push", "-u", "origin", branch]);
    assert.equal(rejected.ok, false);
    assert.match(rejected.out, /non-fast-forward/);

    const repaired = preserveFastForwardHistory(work, branch);
    assert.equal(repaired.ok, true, repaired.detail);
    assert.equal(git(work, ["add", "-A"]).ok, true);
    assert.equal(git(work, ["commit", "-q", "-m", "rerun delivery"]).ok, true);
    const treeAfter = git(work, ["rev-parse", "HEAD^{tree}"]).out.trim();
    assert.equal(treeAfter, treeBefore);
    assert.equal(readFileSync(join(work, "app.txt"), "utf8"), "amended rerun with AC1\n");

    const pushed = git(work, ["push", "-u", "origin", branch]);
    assert.equal(pushed.ok, true, pushed.out);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

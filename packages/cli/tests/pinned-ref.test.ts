import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { trioRootFrom } from "../src/version.ts";
import { ensureTempVersionTag, headCommit, packageVersion, pinnedRefEnv, tagCommit } from "./pinned-ref.ts";

const trio = trioRootFrom(import.meta.url);

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "trio-pin-"));
}

test("the temporary tag resolves through the mirror even when GitHub URLs are rewritten", () => {
  const sha = headCommit(trio);
  const mirror = tempDir();
  try {
    const env = pinnedRefEnv(mirror);
    const resolved = execFileSync("git", ["ls-remote", "https://github.com/gwasan/trio.git", "HEAD"], {
      encoding: "utf8",
      env,
    }).trim();
    assert.equal(resolved.startsWith(sha), true, resolved);
  } finally {
    rmSync(mirror, { recursive: true, force: true });
  }
});

test("a checkout that already has the version tag still pins that commit", () => {
  const version = packageVersion(trio);
  const sha = headCommit(trio);
  const checkout = tempDir();
  const mirror = tempDir();
  const sourceBefore = tagCommit(join(trio, ".git"), version);
  try {
    execFileSync("git", ["clone", "--shared", trio, checkout], { stdio: "pipe" });
    const checkoutGit = join(checkout, ".git");
    const copied = tagCommit(checkoutGit, version);
    if (copied !== sha) {
      if (copied !== undefined) {
        execFileSync("git", ["--git-dir", checkoutGit, "tag", "-d", `v${version}`], { stdio: "pipe" });
      }
      execFileSync("git", ["--git-dir", checkoutGit, "tag", `v${version}`, sha], { stdio: "pipe" });
    }
    const repo = join(mirror, "repo.git");
    execFileSync("git", ["clone", "--bare", "--shared", checkout, repo], { stdio: "pipe" });
    ensureTempVersionTag(repo, version, sha);
    assert.equal(tagCommit(repo, version), sha);
    assert.equal(tagCommit(checkoutGit, version), sha);
    assert.equal(tagCommit(join(trio, ".git"), version), sourceBefore);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
    rmSync(mirror, { recursive: true, force: true });
  }
});

test("a version tag that points at another commit is created only in the temporary copy", () => {
  const version = packageVersion(trio);
  const sha = headCommit(trio);
  const other = execFileSync("git", ["rev-parse", "HEAD~1"], { cwd: trio, encoding: "utf8" }).trim();
  const mirror = tempDir();
  const sourceBefore = tagCommit(join(trio, ".git"), version);
  try {
    const repo = join(mirror, "repo.git");
    execFileSync("git", ["clone", "--bare", "--shared", trio, repo], { stdio: "pipe" });
    const copied = tagCommit(repo, version);
    if (copied !== undefined) {
      execFileSync("git", ["--git-dir", repo, "tag", "-d", `v${version}`], { stdio: "pipe" });
    }
    execFileSync("git", ["--git-dir", repo, "tag", `v${version}`, other], { stdio: "pipe" });
    ensureTempVersionTag(repo, version, sha);
    assert.equal(tagCommit(repo, version), sha);
    assert.equal(tagCommit(join(trio, ".git"), version), sourceBefore);
  } finally {
    rmSync(mirror, { recursive: true, force: true });
  }
});

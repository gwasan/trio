import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { assertSha256, secretProblems } from "../src/check-secrets.ts";
import { createTempDir } from "../src/temp-dir.ts";

const alphabet = "346789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function planted(): string {
  const body = Array.from({ length: 36 }, (_, index) => alphabet[(index * 17 + 5) % alphabet.length]).join("");
  return ["gh", "p_"].join("") + body;
}

test("a checksum mismatch refuses the gitleaks archive", () => {
  const dir = createTempDir("trio-digest-");
  const file = join(dir, "archive.tar.gz");
  writeFileSync(file, "not-the-release");
  assert.throws(() => assertSha256(file, "a".repeat(64), "gitleaks"), /checksum mismatch/);
});

test("a planted key in the pull request diff fails the secrets scan", () => {
  const dir = createTempDir("trio-secrets-");
  const allow = join(dir, "allow.toml");
  writeFileSync(allow, 'title = "empty"\n[extend]\nuseDefault = false\n');
  mkdirSync(join(dir, "notes"), { recursive: true });
  writeFileSync(join(dir, "notes/readme.txt"), "clean\n");
  const git = (args: string[]) => {
    const result = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, `${args.join(" ")}\n${result.stderr}`);
    return result.stdout.trim();
  };
  git(["init", "-q"]);
  git(["add", "."]);
  git(["-c", "user.email=gate@example.com", "-c", "user.name=gate", "commit", "-qm", "base"]);
  const base = git(["rev-parse", "HEAD"]);
  const value = planted();
  writeFileSync(join(dir, "notes/added.txt"), `GITHUB_TOKEN=${value}\n`);
  git(["add", "notes/added.txt"]);
  git(["-c", "user.email=gate@example.com", "-c", "user.name=gate", "commit", "-qm", "add"]);
  const head = git(["rev-parse", "HEAD"]);
  const env = { ...process.env, BASE_SHA: base, HEAD_SHA: head, GITLEAKS_CONFIG: allow };
  const problems = secretProblems(dir, env);
  const text = problems.join("\n");
  assert.match(text, /Fix:/);
  assert.match(text, /gitleaks/);
  assert.equal(text.includes(value), false);
});

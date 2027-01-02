import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { assertSha256, secretProblems } from "../src/check-secrets.ts";
import { repoRoot } from "../src/repo-root.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";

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

function largeRepo(secret: string | undefined): { dir: string; base: string; head: string } {
  const dir = createTempDir("trio-secrets-large-");
  const git = (args: string[]): string => {
    const result = spawnSync("git", ["-C", dir, "-c", "user.email=gate@example.com", "-c", "user.name=gate", ...args], {
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git(["init", "-q"]);
  git(["commit", "-q", "--allow-empty", "-m", "base"]);
  const base = git(["rev-parse", "HEAD"]);
  const line = "clean pull request text with no credential\n";
  const body = line.repeat(Math.ceil((1024 * 1024 + 4096) / line.length));
  writeFileSync(join(dir, "notes.txt"), secret === undefined ? body : `${body}GITHUB_TOKEN=${secret}\n`);
  git(["add", "notes.txt"]);
  git(["commit", "-q", "-m", "add"]);
  return { dir, base, head: git(["rev-parse", "HEAD"]) };
}

test("a pull request diff over 1 MiB with no secret passes the secrets scan", () => {
  const repo = largeRepo(undefined);
  try {
    const diff = spawnSync("git", ["-C", repo.dir, "diff", "--no-ext-diff", "--unified=0", `${repo.base}...${repo.head}`], {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    });
    assert.equal(diff.status, 0, diff.stderr);
    assert.equal(diff.stdout.length > 1024 * 1024, true, String(diff.stdout.length));
    assert.deepEqual(secretProblems(repo.dir, { ...process.env, BASE_SHA: repo.base, HEAD_SHA: repo.head }), []);
  } finally {
    deleteTempDir(repo.dir);
  }
});

test("the same diff over 1 MiB with a planted secret fails the secrets scan", () => {
  const value = planted();
  const repo = largeRepo(value);
  try {
    const text = secretProblems(repo.dir, { ...process.env, BASE_SHA: repo.base, HEAD_SHA: repo.head }).join("\n");
    assert.match(text, /Fix: gitleaks found a secret/);
    assert.equal(text.includes(value), false);
  } finally {
    deleteTempDir(repo.dir);
  }
});

test("a git diff that cannot be read fails the secrets scan closed", () => {
  const repo = largeRepo(undefined);
  try {
    assert.throws(
      () => secretProblems(repo.dir, { ...process.env, BASE_SHA: "1".repeat(40), HEAD_SHA: repo.head }),
      /Fix: git diff .* failed\. The secrets check fails closed\./,
    );
  } finally {
    deleteTempDir(repo.dir);
  }
});

test("only the recorded badge line is allowed, by exact path, rule, and line", () => {
  const replay = "platform/workspace/tests/fixtures/builder-replays/sixth-094cc77.patch";
  const recorded = readFileSync(join(repoRoot(import.meta.url), replay), "utf8");
  const key = `GITHUB_TOKEN=${planted()}\n`;
  const scan = (files: Readonly<Record<string, string>>): string[] => {
    const dir = createTempDir("trio-secrets-allow-");
    try {
      const git = (args: string[]): string => {
        const result = spawnSync("git", ["-C", dir, "-c", "user.email=gate@example.com", "-c", "user.name=gate", ...args], {
          encoding: "utf8",
        });
        assert.equal(result.status, 0, result.stderr);
        return result.stdout.trim();
      };
      git(["init", "-q"]);
      git(["commit", "-q", "--allow-empty", "-m", "base"]);
      const base = git(["rev-parse", "HEAD"]);
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, name)), { recursive: true });
        writeFileSync(join(dir, name), text);
      }
      git(["add", "."]);
      git(["commit", "-q", "-m", "add"]);
      return secretProblems(dir, { ...process.env, BASE_SHA: base, HEAD_SHA: git(["rev-parse", "HEAD"]) });
    } finally {
      deleteTempDir(dir);
    }
  };
  assert.deepEqual(scan({ [replay]: recorded }), []);
  const refused: ReadonlyArray<readonly [Readonly<Record<string, string>>, string]> = [
    [{ "notes/copy.patch": recorded }, "notes/copy.patch:generic-api-key:114"],
    [{ [replay]: `\n${recorded}` }, `${replay}:generic-api-key:115`],
    [{ [replay]: recorded + key }, `${replay}:github-pat:`],
    [{ [replay]: recorded, "notes/added.txt": key }, "notes/added.txt:github-pat:1"],
    [{ "notes/spoof.txt": `++ b/${replay}\n${key}` }, "notes/spoof.txt:github-pat:2"],
  ];
  for (const [files, finding] of refused) {
    const text = scan(files).join("\n");
    assert.match(text, /Fix: gitleaks found a secret/);
    assert.equal(text.includes(finding), true, text);
    assert.equal(text.includes(key.trim()), false);
  }
});

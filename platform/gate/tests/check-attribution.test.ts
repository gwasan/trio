import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { attributionProblems, commitTouchesCode } from "../src/check-attribution.ts";
import { repoRoot } from "../src/repo-root.ts";

const root = repoRoot(import.meta.url);
const script = join(root, "platform/gate/src/check-attribution.ts");

function run(args: readonly string[], cwd = root): { status: number | null; output: string } {
  const result = spawnSync(process.execPath, ["--experimental-strip-types", script, ...args], {
    cwd,
    encoding: "utf8",
  });
  return { status: result.status, output: String(result.stdout ?? "") + String(result.stderr ?? "") };
}

function git(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv = {}): string {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  assert.equal(result.status, 0, String(result.stderr ?? "") + String(result.stdout ?? ""));
  return String(result.stdout ?? "").trim();
}

test("hand-authored code commits from real history fail the attribution check", () => {
  for (const sha of ["53cff5031a72e9d032a5f656514be305769e965a", "bdbe463d0cf3d3c0ed58e34b7db0b044fd84443d"]) {
    const problems = attributionProblems(root, [sha]);
    assert.equal(problems.length > 0, true, sha + " " + problems.join("\n"));
    assert.equal(problems.some((line) => line.includes(sha.slice(0, 7))), true, problems.join("\n"));
    const ran = run(["--commit", sha]);
    assert.equal(ran.status, 1, ran.output);
    assert.match(ran.output, /lacks cloud-agent attribution/);
  }
});

test("cloud-agent authored commits and squash merges with the agent trailer pass", () => {
  assert.deepEqual(attributionProblems(root, ["af68efb"]), []);
  assert.deepEqual(attributionProblems(root, ["2fedafd"]), []);
  const authored = run(["--commit", "af68efb"]);
  assert.equal(authored.status, 0, authored.output);
  assert.match(authored.output, /attribution: ok/);
  const squash = run(["--commit", "2fedafd"]);
  assert.equal(squash.status, 0, squash.output);
});

test("a docs-only commit does not require cloud-agent attribution", () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-attr-docs-"));
  try {
    git(dir, ["init", "-q", "-b", "main"]);
    git(dir, ["config", "user.name", "Local Writer"]);
    git(dir, ["config", "user.email", "local@example.com"]);
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, "docs", "note.md"), "note\n");
    git(dir, ["add", "docs/note.md"]);
    git(dir, ["commit", "-q", "-m", "docs only"]);
    const sha = git(dir, ["rev-parse", "HEAD"]);
    assert.equal(commitTouchesCode(dir, sha), false);
    assert.deepEqual(attributionProblems(dir, [sha], root), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a dated decision record can override a named hand-authored code commit", () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-attr-override-"));
  try {
    git(dir, ["init", "-q", "-b", "main"]);
    git(dir, ["config", "user.name", "Local Writer"]);
    git(dir, ["config", "user.email", "local@example.com"]);
    writeFileSync(join(dir, "engine.ts"), "export const n = 1;\n");
    git(dir, ["add", "engine.ts"]);
    git(dir, ["commit", "-q", "-m", "hand authored"]);
    const sha = git(dir, ["rev-parse", "HEAD"]);
    assert.equal(attributionProblems(dir, [sha], root).length > 0, true);
    mkdirSync(join(dir, "docs", "decisions"), { recursive: true });
    writeFileSync(
      join(dir, "docs", "decisions", "0099-override.md"),
      [
        "# Override",
        "",
        "## Status",
        "",
        "Accepted",
        "",
        "## Date",
        "",
        "2027-01-01",
        "",
        "## Context",
        "",
        "A named commit needs an exception.",
        "",
        "## Decision",
        "",
        "Attribution override: " + sha + " because the history was imported.",
        "",
        "## Evidence",
        "",
        "The commit hash is recorded here.",
        "",
        "## Consequences",
        "",
        "The attribution check skips that commit.",
        "",
        "## Supersedes",
        "",
        "None.",
        "",
      ].join("\n"),
    );
    assert.deepEqual(attributionProblems(dir, [sha], root), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

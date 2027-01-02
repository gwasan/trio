import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { gateSteps } from "../../../packages/cli/src/gate-steps.ts";
import { attributionProblems, commitTouchesCode } from "../src/check-attribution.ts";
import { repoRoot } from "../src/repo-root.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";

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

test("pre-rule commits from main to bdbe463 are named in the dated override and the range check passes", () => {
  const listed = spawnSync("git", ["rev-list", "--reverse", "f65260d..bdbe463"], { cwd: root, encoding: "utf8" });
  assert.equal(listed.status, 0, listed.stderr);
  const shas = String(listed.stdout ?? "").trim().split("\n").filter(Boolean);
  assert.equal(shas.length, 54, shas.join("\n"));
  for (const sha of shas) {
    assert.equal(sha.length, 40, sha);
    assert.deepEqual(attributionProblems(root, [sha]), [], sha);
  }
  const base = git(root, ["rev-parse", "origin/main"]);
  const head = git(root, ["rev-parse", "HEAD"]);
  const ranged = run(["--range", base + ".." + head]);
  assert.equal(ranged.status, 0, ranged.output);
  assert.match(ranged.output, /attribution: ok/);
});

test("a new hand-authored code commit still fails the attribution check", () => {
  const dir = createTempDir("trio-attr-hand-");
  try {
    git(dir, ["init", "-q", "-b", "main"]);
    git(dir, ["config", "user.name", "Local Writer"]);
    git(dir, ["config", "user.email", "local@example.com"]);
    writeFileSync(join(dir, "engine.ts"), "export const n = 1;\n");
    git(dir, ["add", "engine.ts"]);
    git(dir, ["commit", "-q", "-m", "hand authored"]);
    const sha = git(dir, ["rev-parse", "HEAD"]);
    const problems = attributionProblems(dir, [sha], root);
    assert.equal(problems.length > 0, true, problems.join("\n"));
    assert.match(problems.join("\n"), /lacks cloud-agent attribution/);
    const ran = run(["--commit", sha], dir);
    assert.equal(ran.status, 1, ran.output);
    assert.match(ran.output, /lacks cloud-agent attribution/);
  } finally {
    deleteTempDir(dir);
  }
});

test("cloud-agent authored commits and squash merges with the agent trailer pass", () => {
  assert.deepEqual(attributionProblems(root, ["f27f6bf14068e4d13a7ac41ee4f672c595fc423e"]), []);
  assert.deepEqual(attributionProblems(root, ["2fedafd"]), []);
  const authored = run(["--commit", "f27f6bf14068e4d13a7ac41ee4f672c595fc423e"]);
  assert.equal(authored.status, 0, authored.output);
  assert.match(authored.output, /attribution: ok/);
  const squash = run(["--commit", "2fedafd"]);
  assert.equal(squash.status, 0, squash.output);
});

test("a commit that touches both docs and code is not exempt", () => {
  const dir = createTempDir("trio-attr-mixed-");
  try {
    git(dir, ["init", "-q", "-b", "main"]);
    git(dir, ["config", "user.name", "Local Writer"]);
    git(dir, ["config", "user.email", "local@example.com"]);
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, "docs", "note.md"), "note\n");
    writeFileSync(join(dir, "engine.ts"), "export const n = 1;\n");
    git(dir, ["add", "docs/note.md", "engine.ts"]);
    git(dir, ["commit", "-q", "-m", "docs and code"]);
    const sha = git(dir, ["rev-parse", "HEAD"]);
    assert.equal(commitTouchesCode(dir, sha), true);
    const problems = attributionProblems(dir, [sha], root);
    assert.equal(problems.length > 0, true, problems.join("\n"));
    assert.match(problems.join("\n"), /lacks cloud-agent attribution/);
  } finally {
    deleteTempDir(dir);
  }
});

test("the local gate runs the attribution check over a configurable base to head range", () => {
  assert.equal(
    gateSteps.some((step) => step.name === "attribution" && step.args.includes("platform/gate/src/check-attribution.ts")),
    true,
  );
  const base = git(root, ["rev-parse", "origin/main"]);
  const head = git(root, ["rev-parse", "HEAD"]);
  const passed = spawnSync(process.execPath, ["--experimental-strip-types", script], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, BASE_SHA: base, HEAD_SHA: head },
  });
  const passedOut = String(passed.stdout ?? "") + String(passed.stderr ?? "");
  assert.equal(passed.status, 0, passedOut);
  assert.match(passedOut, /attribution: ok/);
  const overridden = spawnSync(process.execPath, ["--experimental-strip-types", script], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      TRIO_ATTRIBUTION_BASE: "53cff5031a72e9d032a5f656514be305769e965a^",
      TRIO_ATTRIBUTION_HEAD: "53cff5031a72e9d032a5f656514be305769e965a",
    },
  });
  const overriddenOut = String(overridden.stdout ?? "") + String(overridden.stderr ?? "");
  assert.equal(overridden.status, 0, overriddenOut);
  const dir = createTempDir("trio-attr-gate-");
  try {
    git(dir, ["init", "-q", "-b", "main"]);
    git(dir, ["config", "user.name", "Local Writer"]);
    git(dir, ["config", "user.email", "local@example.com"]);
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, "docs", "note.md"), "note\n");
    git(dir, ["add", "docs/note.md"]);
    git(dir, ["commit", "-q", "-m", "docs only"]);
    const rangeBase = git(dir, ["rev-parse", "HEAD"]);
    writeFileSync(join(dir, "engine.ts"), "export const n = 1;\n");
    git(dir, ["add", "engine.ts"]);
    git(dir, ["commit", "-q", "-m", "hand authored"]);
    const rangeHead = git(dir, ["rev-parse", "HEAD"]);
    const refused = spawnSync(process.execPath, ["--experimental-strip-types", script], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, BASE_SHA: rangeBase, HEAD_SHA: rangeHead },
    });
    const refusedOut = String(refused.stdout ?? "") + String(refused.stderr ?? "");
    assert.equal(refused.status, 1, refusedOut);
    assert.match(refusedOut, /lacks cloud-agent attribution/);
  } finally {
    deleteTempDir(dir);
  }
});

test("a docs-only commit does not require cloud-agent attribution", () => {
  const dir = createTempDir("trio-attr-docs-");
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
    deleteTempDir(dir);
  }
});

test("a dated decision record can override a named hand-authored code commit", () => {
  const dir = createTempDir("trio-attr-override-");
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
    deleteTempDir(dir);
  }
});

test("a range with no commits passes and a range that cannot be read still fails", () => {
  const dir = createTempDir("trio-attr-empty-");
  try {
    git(dir, ["init", "-q", "-b", "main"]);
    git(dir, ["config", "user.name", "Local Writer"]);
    git(dir, ["config", "user.email", "local@example.com"]);
    writeFileSync(join(dir, "engine.ts"), "export const n = 1;\n");
    git(dir, ["add", "engine.ts"]);
    git(dir, ["commit", "-q", "-m", "first"]);
    const first = git(dir, ["rev-parse", "HEAD"]);
    writeFileSync(join(dir, "engine.ts"), "export const n = 2;\n");
    git(dir, ["commit", "-q", "-a", "-m", "second"]);
    const second = git(dir, ["rev-parse", "HEAD"]);
    const env = { ...process.env };
    for (const key of ["BASE_SHA", "HEAD_SHA", "GITHUB_SHA", "TRIO_ATTRIBUTION_BASE", "TRIO_ATTRIBUTION_HEAD"]) delete env[key];
    const check = (args: readonly string[], extra: NodeJS.ProcessEnv = {}): { status: number | null; output: string } => {
      const result = spawnSync(process.execPath, ["--experimental-strip-types", script, ...args], {
        cwd: dir,
        encoding: "utf8",
        env: { ...env, ...extra },
      });
      return { status: result.status, output: String(result.stdout ?? "") + String(result.stderr ?? "") };
    };
    const empty = [
      check([], { BASE_SHA: second, HEAD_SHA: second }),
      check(["--range", second + ".." + second]),
      check(["--range", second + ".." + first]),
      check([]),
    ];
    for (const ran of empty) {
      assert.equal(ran.status, 0, ran.output);
      assert.equal(ran.output.trim(), "attribution: ok (no commits in range)");
    }
    const missing = "0123456789012345678901234567890123456789";
    for (const ran of [check([], { BASE_SHA: missing, HEAD_SHA: second }), check(["--range", missing + ".." + second])]) {
      assert.equal(ran.status, 1, ran.output);
      assert.match(ran.output, /Fix: commit range .+ could not be read/);
    }
    const handAuthored = check(["--range", first + ".." + second]);
    assert.equal(handAuthored.status, 1, handAuthored.output);
    assert.match(handAuthored.output, /lacks cloud-agent attribution/);
  } finally {
    deleteTempDir(dir);
  }
});

type Commit = { readonly file?: string; readonly author?: string; readonly message?: string };

function inRepo(check: (dir: string, commit: (options?: Commit) => string) => void): void {
  const dir = createTempDir("trio-attr-cases-");
  try {
    git(dir, ["init", "-q", "-b", "main"]);
    git(dir, ["config", "user.name", "Local Writer"]);
    git(dir, ["config", "user.email", "local@example.com"]);
    let count = 0;
    check(dir, (options = {}) => {
      count += 1;
      if (options.file !== undefined) {
        mkdirSync(join(dir, options.file, ".."), { recursive: true });
        writeFileSync(join(dir, options.file), String(count) + "\n");
        git(dir, ["add", "."]);
      }
      const author = options.author === undefined ? [] : ["--author", options.author];
      git(dir, ["commit", "-q", "--allow-empty", ...author, "-m", options.message ?? "change"]);
      return git(dir, ["rev-parse", "HEAD"]);
    });
  } finally {
    deleteTempDir(dir);
  }
}

test("only the full agent identity counts, as the author or as a trailer", () => {
  const agent = "Cursor Agent <cursoragent@cursor.com>";
  const wrongName = "Local Writer <cursoragent@cursor.com>";
  const wrongEmail = "Cursor Agent <local@example.com>";
  const person = "Local Writer <local@example.com>";
  inRepo((dir, commit) => {
    const passes = (options: Commit): boolean => attributionProblems(dir, [commit({ file: "engine.ts", ...options })], root).length === 0;
    assert.equal(passes({ author: agent }), true);
    assert.equal(passes({ message: "change\n\nCo-authored-by: " + agent }), true);
    for (const identity of [wrongName, wrongEmail, person]) {
      assert.equal(passes({ author: identity }), false, identity);
      assert.equal(passes({ message: "change\n\nCo-authored-by: " + identity }), false, identity);
    }
  });
});

test("only docs and fixture paths are exempt, and empty and merge commits are not", () => {
  inRepo((dir, commit) => {
    commit({ file: "engine.ts" });
    for (const file of ["docs/note.md", "fixtures/one.txt", "tests/fixtures/one.txt"]) {
      assert.deepEqual(attributionProblems(dir, [commit({ file })], root), [], file);
    }
    for (const file of ["packages/docs/index.ts", "docs.ts", "fixtures.ts"]) {
      assert.equal(attributionProblems(dir, [commit({ file })], root).length, 1, file);
    }
    assert.equal(attributionProblems(dir, [commit()], root).length, 1);
    git(dir, ["checkout", "-q", "-b", "side"]);
    commit({ file: "side.ts" });
    git(dir, ["checkout", "-q", "main"]);
    commit({ file: "main.ts" });
    git(dir, ["merge", "-q", "--no-ff", "-m", "merge", "side"]);
    assert.equal(attributionProblems(dir, [git(dir, ["rev-parse", "HEAD"])], root).length, 1);
  });
});

test("an override needs a date, the full hash, and a reason", () => {
  inRepo((dir, commit) => {
    const sha = commit({ file: "engine.ts" });
    mkdirSync(join(dir, "docs/decisions"), { recursive: true });
    const allowed = (date: string, line: string): boolean => {
      writeFileSync(join(dir, "docs/decisions/0099-override.md"), "# Override\n\n" + date + "## Decision\n\n" + line + "\n");
      return attributionProblems(dir, [sha], root).length === 0;
    };
    const dated = "## Date\n\n2027-01-01\n\n";
    const reason = " because the history was imported.";
    assert.equal(allowed(dated, "Attribution override: " + sha + reason), true);
    assert.equal(allowed("", "Attribution override: " + sha + reason), false);
    assert.equal(allowed("## Date\n\n", "Attribution override: " + sha + reason), false);
    assert.equal(allowed(dated, "Attribution override: " + sha), false);
    assert.equal(allowed(dated, "Attribution override: " + sha.slice(0, 7) + reason), false);
  });
});

test("a missing commit, an empty identity list, and a base without a head are not skipped", () => {
  inRepo((dir, commit) => {
    const first = commit({ file: "engine.ts" });
    commit({ file: "engine.ts" });
    assert.match(attributionProblems(dir, ["0123456789012345678901234567890123456789"], root).join("\n"), /was not found/);
    assert.match(attributionProblems(dir, [first], dir).join("\n"), /lists no cloud-agent identities/);
    const env = { ...process.env };
    for (const key of ["BASE_SHA", "HEAD_SHA", "GITHUB_SHA", "TRIO_ATTRIBUTION_BASE", "TRIO_ATTRIBUTION_HEAD"]) delete env[key];
    for (const key of ["BASE_SHA", "TRIO_ATTRIBUTION_BASE"]) {
      const ran = spawnSync(process.execPath, ["--experimental-strip-types", script], {
        cwd: dir,
        encoding: "utf8",
        env: { ...env, [key]: first },
      });
      assert.equal(ran.status, 1, ran.stdout);
      assert.match(ran.stderr, /lacks cloud-agent attribution/);
    }
  });
});

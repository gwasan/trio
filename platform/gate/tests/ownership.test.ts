import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";

import { checkOwnership } from "../src/check-ownership.ts";
import { repoRoot } from "../src/repo-root.ts";
import { REQUIRED_TEAMS } from "../src/teams.ts";

const root = repoRoot(import.meta.url);

const skipCopy = new Set(["node_modules", ".git", ".venv", "test-results", "playwright-report"]);

function copyRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "trio-ownership-"));
  cpSync(root, dir, {
    recursive: true,
    filter: (source) => {
      const rel = relative(root, source);
      if (rel === "") return true;
      const top = rel.split("/")[0] ?? "";
      return !skipCopy.has(top);
    },
  });
  return dir;
}

test("CODEOWNERS matches the approved teams and the placeholder owner", () => {
  assert.deepEqual(checkOwnership(root), []);
});

test("an extra CODEOWNERS line is rejected", () => {
  const dir = copyRepo();
  try {
    const file = join(dir, "CODEOWNERS");
    writeFileSync(file, `${readFileSync(file, "utf8")}\n* @other\n`, "utf8");
    const problems = checkOwnership(dir).join("\n");
    assert.match(problems, /Fix:/);
    assert.match(problems, /CODEOWNERS/);
    assert.match(problems, /\* @other|line \*/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a repeated CODEOWNERS pattern is rejected", () => {
  const dir = copyRepo();
  try {
    const file = join(dir, "CODEOWNERS");
    writeFileSync(file, `${readFileSync(file, "utf8")}\n/apis/payments/ @other\n`, "utf8");
    const problems = checkOwnership(dir).join("\n");
    assert.match(problems, /Fix:/);
    assert.match(problems, /\/apis\/payments\//);
    assert.match(problems, /more than once/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a new team folder with no CODEOWNERS line is rejected", () => {
  const dir = copyRepo();
  try {
    mkdirSync(join(dir, "config/teams/billing"));
    const problems = checkOwnership(dir).join("\n");
    assert.match(problems, /billing is not an approved team/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a new api folder with no CODEOWNERS line is rejected", () => {
  const dir = copyRepo();
  try {
    mkdirSync(join(dir, "apis/billing"));
    const problems = checkOwnership(dir).join("\n");
    assert.match(problems, /billing is not an approved team/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an alternate CODEOWNERS file is rejected", () => {
  const dir = copyRepo();
  try {
    writeFileSync(join(dir, ".github/CODEOWNERS"), "* @other\n");
    mkdirSync(join(dir, "docs"));
    writeFileSync(join(dir, "docs/CODEOWNERS"), "* @other\n");
    const problems = checkOwnership(dir).join("\n");
    assert.match(problems, /Fix:/);
    assert.match(problems, /\.github\/CODEOWNERS/);
    assert.match(problems, /docs\/CODEOWNERS/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a platform or dot folder under a team root is rejected", () => {
  const dir = copyRepo();
  try {
    mkdirSync(join(dir, "screens/platform"));
    mkdirSync(join(dir, "apis/.hidden"));
    const problems = checkOwnership(dir).join("\n");
    assert.match(problems, /screens\/platform/);
    assert.match(problems, /apis\/\.hidden/);
    assert.match(problems, /Fix:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the portal lists the same teams in the same order", () => {
  const source = readFileSync(join(root, "platform/portal/src/teams.ts"), "utf8");
  const match = source.match(/TEAMS = \[([^\]]+)\]/);
  const listed = match?.[1]?.match(/"([^"]+)"/g)?.map((token) => token.slice(1, -1));
  assert.deepEqual(listed, [...REQUIRED_TEAMS]);
});

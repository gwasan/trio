import assert from "node:assert/strict";
import { cpSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";

import { checkOwnership } from "../src/check-ownership.ts";
import { layoutProblems } from "../src/layout.ts";
import { repoRoot } from "../src/repo-root.ts";
import { approvedTeams } from "../src/teams.ts";
import { createTempDir, deleteTempDir, deleteTrackedTempDirs } from "../src/temp-dir.ts";
import { portalTeamNames } from "../../portal/src/links.ts";

after(() => {
  deleteTrackedTempDirs();
});

const root = repoRoot(import.meta.url);

const skipCopy = new Set(["node_modules", ".git", ".venv", "test-results", "playwright-report"]);

function copyTree(source: string, dest: string): void {
  mkdirSync(dest, { recursive: true });
  let names: string[];
  try {
    names = readdirSync(source);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return;
    throw error;
  }
  for (const name of names) {
    if (skipCopy.has(name)) continue;
    const from = join(source, name);
    const to = join(dest, name);
    let info;
    try {
      info = statSync(from);
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") continue;
      throw error;
    }
    if (info.isDirectory()) copyTree(from, to);
    else cpSync(from, to);
  }
}

function copyRepo(): string {
  const dir = createTempDir("trio-ownership-");
  copyTree(root, dir);
  return dir;
}

test("CODEOWNERS matches the approved teams and the placeholder owner", () => {
  assert.deepEqual(checkOwnership(root), []);
});

test("config and the gate scripts have a code owner", () => {
  const text = readFileSync(join(root, "CODEOWNERS"), "utf8");
  assert.match(text, /^\/config\/ @gwasan$/m);
  assert.match(text, /^\/platform\/gate\/ @gwasan$/m);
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
    deleteTempDir(dir);
  }
});

test("a repeated CODEOWNERS pattern is rejected", () => {
  const dir = copyRepo();
  try {
    const file = join(dir, "CODEOWNERS");
    writeFileSync(file, `${readFileSync(file, "utf8")}\n/platform/ @other\n`, "utf8");
    mkdirSync(join(dir, "config/teams/payments"), { recursive: true });
    writeFileSync(
      join(dir, "config/teams/payments/team.yaml"),
      "team: payments\nextra_checks: []\ntools: []\n",
    );
    writeFileSync(file, `${readFileSync(file, "utf8")}\n/apis/payments/ @gwasan\n/apis/payments/ @other\n`, "utf8");
    const problems = checkOwnership(dir).join("\n");
    assert.match(problems, /Fix:/);
    assert.match(problems, /\/platform\//);
    assert.match(problems, /\/apis\/payments\//);
    assert.match(problems, /more than once/);
  } finally {
    deleteTempDir(dir);
  }
});

test("a new team folder with no CODEOWNERS line is rejected", () => {
  const dir = copyRepo();
  try {
    mkdirSync(join(dir, "config/teams/billing"), { recursive: true });
    const problems = checkOwnership(dir).join("\n");
    assert.match(problems, /billing is not an approved team/);
  } finally {
    deleteTempDir(dir);
  }
});

test("a new api folder with no CODEOWNERS line is rejected", () => {
  const dir = copyRepo();
  try {
    mkdirSync(join(dir, "apis/billing"), { recursive: true });
    const problems = checkOwnership(dir).join("\n");
    assert.match(problems, /billing is not an approved team/);
  } finally {
    deleteTempDir(dir);
  }
});

test("an alternate CODEOWNERS file is rejected", () => {
  const dir = copyRepo();
  try {
    writeFileSync(join(dir, ".github/CODEOWNERS"), "* @other\n");
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, "docs/CODEOWNERS"), "* @other\n");
    const problems = checkOwnership(dir).join("\n");
    assert.match(problems, /Fix:/);
    assert.match(problems, /\.github\/CODEOWNERS/);
    assert.match(problems, /docs\/CODEOWNERS/);
  } finally {
    deleteTempDir(dir);
  }
});

test("a platform or dot folder under a team root is rejected", () => {
  const dir = copyRepo();
  try {
    mkdirSync(join(dir, "screens/platform"), { recursive: true });
    mkdirSync(join(dir, "apis/.hidden"), { recursive: true });
    const problems = checkOwnership(dir).join("\n");
    assert.match(problems, /screens\/platform/);
    assert.match(problems, /apis\/\.hidden/);
    assert.match(problems, /Fix:/);
  } finally {
    deleteTempDir(dir);
  }
});

test("the portal lists the same teams in the same order", () => {
  assert.deepEqual([...portalTeamNames(root)], approvedTeams(root));
  const demo = join(root, "template/fixtures/demo");
  assert.deepEqual(layoutProblems(demo), []);
  assert.deepEqual([...portalTeamNames(demo)], approvedTeams(demo));
  assert.deepEqual(approvedTeams(demo), ["accounts", "catalog", "orders", "payments", "support"]);
});

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import {
  acceptanceProblems,
  acceptanceProblemsForSpecs,
  isBuildBranch,
  lockedCheckProblems,
} from "../src/check-acceptance.ts";
import { repoRoot } from "../src/repo-root.ts";
import { parseSpec } from "../src/spec-front.ts";
import { createTempDir } from "../src/temp-dir.ts";

const root = repoRoot(import.meta.url);
const refund = "apps/payments/api/tests/refund.test.ts";

function spec(says: string, testPath = refund): string {
  return `---
identifier: payments-20261217-01
team: payments
state: spec-drafted
checks:
  - { number: 1, says: "${says}", test: "${testPath}" }
evidence:
  - { kind: test, ref: "${testPath}" }
---
Why: A refund over the paid amount is refused.
`;
}

const runs = new Set([refund, "platform/gate/tests/acceptance.test.ts"]);

function bodies(text: string): (file: string) => string | undefined {
  return (file) => (file === refund ? text : undefined);
}

const realTest = `import { test } from "node:test";\ntest("refund is refused", () => {});\n`;

test("an acceptance check names a test the gate runs", () => {
  assert.deepEqual(acceptanceProblemsForSpecs([{ path: "specs/payments/payments-20261217-01.md", text: spec("refused") }], runs, bodies(realTest)), []);
});

test("mutating an acceptance check onto a missing test fails the gate", () => {
  const missing = spec("refused", "apps/payments/api/tests/missing.test.ts");
  const problems = acceptanceProblemsForSpecs(
    [{ path: "specs/payments/payments-20261217-01.md", text: missing }],
    runs,
    bodies(realTest),
  ).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /missing\.test\.ts/);
  assert.match(problems, /does not run/);
});

test("mutating a named test so it has no test call fails the gate", () => {
  const gutted = `export const value = 1;\n`;
  const problems = acceptanceProblemsForSpecs(
    [{ path: "specs/payments/payments-20261217-01.md", text: spec("refused") }],
    runs,
    bodies(gutted),
  ).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /no test call/);
});

test("a check with no test name fails the gate", () => {
  const text = spec("refused").replace(`test: "${refund}"`, 'test: ""');
  const problems = acceptanceProblemsForSpecs(
    [{ path: "specs/payments/payments-20261217-01.md", text }],
    runs,
    bodies(realTest),
  ).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /does not name a test/);
});

test("mutating acceptance-check text on a build branch fails the gate", () => {
  assert.equal(isBuildBranch("work/payments/payments-20261217-01"), true);
  assert.equal(isBuildBranch("spec/payments/payments-20261217-01"), false);
  const problems = lockedCheckProblems("work/payments/payments-20261217-01", [
    {
      path: "specs/payments/payments-20261217-01.md",
      base: spec("refused"),
      head: spec("accepted"),
    },
  ]).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /acceptance-check text/);
  assert.match(problems, /work\/payments\/payments-20261217-01/);
});

test("the same acceptance-check mutation is allowed on a spec branch", () => {
  assert.deepEqual(
    lockedCheckProblems("spec/payments/payments-20261217-01", [
      {
        path: "specs/payments/payments-20261217-01.md",
        base: spec("refused"),
        head: spec("accepted"),
      },
    ]),
    [],
  );
});

test("a build branch may change the spec body and may add a new spec", () => {
  const head = spec("refused").replace("Why: A refund over the paid amount is refused.", "Why: Wording only.");
  assert.deepEqual(
    lockedCheckProblems("work/payments/payments-20261217-01", [
      { path: "specs/payments/payments-20261217-01.md", base: spec("refused"), head },
      { path: "specs/payments/payments-20261217-02.md", base: undefined, head: spec("other") },
    ]),
    [],
  );
});

test("a build branch with no spec changes passes on this repository", () => {
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
  assert.equal(head.status, 0, head.stderr);
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "platform/gate/src/check-acceptance.ts"],
    {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, HEAD_REF: "work/payments/x", BASE_SHA: head.stdout.trim() },
    },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /acceptance: ok/);
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /platform\/gate\/fixtures/);
  for (const path of [
    "template/fixtures/demo/specs/payments/payments-20261216-01.md",
    "template/fixtures/demo/specs/payments/payments-20261217-02.md",
  ]) {
    const main = spawnSync("git", ["show", `origin/main:${path}`], { cwd: root, encoding: "utf8" });
    assert.equal(main.status, 0, main.stderr);
    const before = parseSpec(main.stdout, path);
    const after = parseSpec(readFileSync(join(root, path), "utf8"), path);
    assert.equal(before.ok, true, path);
    assert.equal(after.ok, true, path);
    if (!before.ok || !after.ok) continue;
    assert.deepEqual(
      after.checks.map((check) => check.says),
      before.checks.map((check) => check.says),
    );
    assert.deepEqual(
      after.checks.map((check) => check.test),
      before.checks.map((check) => migratedTestPath(check.test)),
    );
  }
});

function migratedTestPath(path: string): string {
  return path
    .replace(/^(template\/fixtures\/demo\/)?apis\/([^/]+)\//, "$1apps/$2/api/")
    .replace(/^(template\/fixtures\/demo\/)?screens\/([^/]+)\//, "$1apps/$2/web/");
}

test("editing or deleting the payments spec fails on a build branch", () => {
  const real = readFileSync(join(root, "template/fixtures/demo/specs/payments/payments-20261216-01.md"), "utf8");
  const branch = "work/payments/x";
  const path = "template/fixtures/demo/specs/payments/payments-20261216-01.md";
  const edited = real.replace("listPayments returns the seeded test fares", "listPayments returns nothing");
  assert.notEqual(edited, real);
  const editedProblems = lockedCheckProblems(branch, [{ path, base: real, head: edited }]).join("\n");
  assert.match(editedProblems, /Fix:/);
  assert.match(editedProblems, /acceptance-check text/);
  assert.match(editedProblems, /payments-20261216-01/);
  const deletedProblems = lockedCheckProblems(branch, [{ path, base: real, head: undefined }]).join("\n");
  assert.match(deletedProblems, /Fix:/);
  assert.match(deletedProblems, /acceptance-check text/);
});

test("a fixture spec is ignored and deleting the payments spec is caught", () => {
  const dir = createTempDir("trio-fixture-spec-");
  const payments = "template/fixtures/demo/specs/payments/payments-20261216-01.md";
  const fixture = "platform/gate/fixtures/duplicate-specs/specs/payments/old.md";
  const testPath = "template/fixtures/demo/apps/payments/api/tests/payments.test.ts";
  mkdirSync(join(dir, "template/fixtures/demo/specs/payments"), { recursive: true });
  mkdirSync(join(dir, "platform/gate/fixtures/duplicate-specs/specs/payments"), { recursive: true });
  mkdirSync(join(dir, "template/fixtures/demo/apps/payments/api/tests"), { recursive: true });
  writeFileSync(join(dir, testPath), realTest);
  const real = readFileSync(join(root, payments), "utf8");
  writeFileSync(join(dir, payments), real);
  writeFileSync(join(dir, fixture), real);
  const git = (args: string[]) => {
    const result = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, `${args.join(" ")}\n${result.stderr}`);
    return result.stdout.trim();
  };
  git(["init", "-q"]);
  git(["add", "."]);
  git(["-c", "user.email=gate@example.com", "-c", "user.name=gate", "commit", "-qm", "base"]);
  const base = git(["rev-parse", "HEAD"]);
  git(["rm", "-q", fixture]);
  git(["-c", "user.email=gate@example.com", "-c", "user.name=gate", "commit", "-qm", "drop fixture"]);
  const dropped = git(["rev-parse", "HEAD"]);
  assert.deepEqual(
    acceptanceProblems(dir, { ...process.env, BASE_SHA: base, HEAD_SHA: dropped, HEAD_REF: "work/payments/x" }),
    [],
  );
  const edited = real.replace("listPayments returns the seeded test fares", "listPayments returns nothing");
  writeFileSync(join(dir, payments), edited);
  git(["add", payments]);
  git(["-c", "user.email=gate@example.com", "-c", "user.name=gate", "commit", "-qm", "edit"]);
  const editProblems = acceptanceProblems(dir, {
    ...process.env,
    BASE_SHA: base,
    HEAD_SHA: git(["rev-parse", "HEAD"]),
    HEAD_REF: "work/payments/x",
  }).join("\n");
  assert.match(editProblems, /acceptance-check text/);
  assert.match(editProblems, /payments-20261216-01/);
  git(["rm", "-q", payments]);
  git(["-c", "user.email=gate@example.com", "-c", "user.name=gate", "commit", "-qm", "delete"]);
  const deleteProblems = acceptanceProblems(dir, {
    ...process.env,
    BASE_SHA: base,
    HEAD_SHA: git(["rev-parse", "HEAD"]),
    HEAD_REF: "work/payments/x",
  }).join("\n");
  assert.match(deleteProblems, /acceptance-check text/);
  assert.match(deleteProblems, /payments-20261216-01/);
});

test("the repository's acceptance checks name tests the gate runs", () => {
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "platform/gate/src/check-acceptance.ts"],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /acceptance: ok/);
});

test("a build branch in git that mutates acceptance-check text fails the gate", () => {
  const dir = createTempDir("trio-acceptance-");
  const specPath = join(dir, "specs/payments/payments-20261217-01.md");
  mkdirSync(join(dir, "specs/payments"), { recursive: true });
  mkdirSync(join(dir, "apps/payments/api/tests"), { recursive: true });
  writeFileSync(join(dir, "apps/payments/api/tests/refund.test.ts"), realTest);
  writeFileSync(specPath, spec("refused"));
  const git = (args: string[]) => {
    const result = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, `${args.join(" ")}\n${result.stderr}`);
    return result.stdout.trim();
  };
  git(["init", "-q"]);
  git(["add", "."]);
  git(["-c", "user.email=gate@example.com", "-c", "user.name=gate", "commit", "-qm", "spec"]);
  const base = git(["rev-parse", "HEAD"]);
  writeFileSync(specPath, spec("accepted"));
  git(["add", "."]);
  git(["-c", "user.email=gate@example.com", "-c", "user.name=gate", "commit", "-qm", "mutate"]);
  const head = git(["rev-parse", "HEAD"]);
  const problems = acceptanceProblems(dir, {
    ...process.env,
    BASE_SHA: base,
    HEAD_SHA: head,
    HEAD_REF: "work/payments/payments-20261217-01",
  }).join("\n");
  assert.match(problems, /acceptance-check text/);
});

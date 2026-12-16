import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  duplicateSpecProblems,
  evidenceProblems,
  hasNewAssertion,
  hasRealTestCall,
  missingTeamTestProblems,
  parseNameStatus,
  sameTestContent,
} from "../src/check-evidence.ts";
import { repoRoot } from "../src/repo-root.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";

const root = repoRoot(import.meta.url);

function changed(name: string): string[] {
  return readFileSync(join(root, "platform/gate/fixtures/changed", name), "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

test("a team source change with no test fails the gate", () => {
  const problems = missingTeamTestProblems(changed("payments-src-no-test.txt")).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /apps\/payments\/api\/src\/index\.ts/);
  assert.match(problems, /apps\/payments\/web\/src\/index\.ts/);
  assert.match(problems, /payments/);
  assert.match(problems, /test/);
});

test("a team source change with a test for that team passes", () => {
  assert.deepEqual(missingTeamTestProblems(changed("payments-src-with-test.txt")), []);
});

test("a gate mutation fixture is not a team source change", () => {
  assert.deepEqual(
    missingTeamTestProblems(["platform/gate/fixtures/mutations/apps/payments/api/src/timer-import.ts"]),
    [],
  );
});

test("team source under the runtime spike still needs a test", () => {
  const problems = missingTeamTestProblems(changed("spike-src-no-test.txt")).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /spikes\/runtime\/fixtures\/apps\/payments\/api\/src\/index\.ts/);
  assert.match(problems, /spikes\/runtime\/fixtures\/apps\/payments\/web\/src\/index\.ts/);
  assert.match(problems, /payments/);
});

test("duplicate specs under the runtime spike fail the gate", () => {
  const problems = duplicateSpecProblems(join(root, "platform/gate/fixtures/spike-duplicate-specs")).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /payments-20261217-01/);
  assert.match(problems, /spikes\/runtime\/specs\/payments\/payments-20261217-01-old-name\.md/);
  assert.match(problems, /spikes\/runtime\/specs\/payments\/payments-20261217-01-new-name\.md/);
});

test("two specs with the same work item id fail the gate", () => {
  const problems = duplicateSpecProblems(join(root, "platform/gate/fixtures/duplicate-specs")).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /payments-20261217-01/);
  assert.match(problems, /payments-20261217-01-old-name\.md/);
  assert.match(problems, /payments-20261217-01-new-name\.md/);
});

test("the repository has no duplicate work item ids", () => {
  assert.deepEqual(duplicateSpecProblems(root), []);
});

test("the platform model is not a work-item spec", () => {
  const spec = readFileSync(join(root, "specs/platform/2026-12-16-prototype-design.md"), "utf8");
  assert.match(spec, /`specs\/<team>\/<identifier>\.md`/);
  assert.doesNotMatch(spec, /<identifier>-<name>\.md/);
  assert.match(spec, /specs\/platform\/model\/WorkItem\.tla/);
  readFileSync(join(root, "specs/platform/model/WorkItem.tla"), "utf8");
  readFileSync(join(root, "specs/platform/model/WorkItem.cfg"), "utf8");
  const problems = duplicateSpecProblems(join(root, "platform/gate/fixtures/model-not-a-spec")).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /payments-20261217-01/);
  assert.match(problems, /specs\/platform\/model\/note\.md/);
  assert.match(problems, /specs\/payments\/payments-20261217-01\.md/);
});

const realTest = "import { test } from 'node:test';\ntest('the fare is shown', () => {});\n";
const assertedTest =
  "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('the fare is shown', () => { assert.equal(1, 1); });\n";
const commentOnly = "// test('the fare is shown', () => {})\n/* it('hidden', () => {}) */\nconst sample = \"test('nope', () => {})\";\n";

test("a deleted test does not count as a changed test", () => {
  const problems = missingTeamTestProblems(
    ["apps/payments/api/src/index.ts", "apps/payments/api/tests/fare.test.ts"],
    { deleted: ["apps/payments/api/tests/fare.test.ts"], read: () => realTest },
  ).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /apps\/payments\/api\/src\/index\.ts/);
  assert.match(problems, /deletes/);
  assert.match(problems, /apps\/payments\/api\/tests\/fare\.test\.ts/);
});

test("a deleted test plus a real new test passes", () => {
  assert.deepEqual(
    missingTeamTestProblems(
      ["apps/payments/api/src/index.ts", "apps/payments/api/tests/fare.test.ts", "apps/payments/api/tests/fare-next.test.ts"],
      {
        deleted: ["apps/payments/api/tests/fare.test.ts"],
        read: (path) => (path.endsWith("fare-next.test.ts") ? assertedTest : undefined),
      },
    ),
    [],
  );
});

test("an empty or comment-only test file does not count", () => {
  assert.equal(hasRealTestCall(commentOnly), false);
  assert.equal(hasRealTestCall(""), false);
  assert.equal(hasRealTestCall(realTest), true);
  const problems = missingTeamTestProblems(
    ["apps/payments/web/src/index.ts", "apps/payments/web/tests/empty.test.ts"],
    { read: () => commentOnly },
  ).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /apps\/payments\/web\/src\/index\.ts/);
});

test("a file with a real test call counts", () => {
  assert.equal(hasRealTestCall(realTest), true);
  assert.deepEqual(
    missingTeamTestProblems(["apps/payments/api/src/index.ts", "apps/payments/api/tests/fare.test.ts"], {
      read: () => assertedTest,
    }),
    [],
  );
});

test("a pure rename of source and its test does not demand a new test", () => {
  assert.deepEqual(
    missingTeamTestProblems(
      [
        "template/fixtures/demo/apps/accounts/api/src/index.ts",
        "template/fixtures/demo/apps/accounts/api/tests/entry.test.ts",
      ],
      {
        renameOnly: [
          "template/fixtures/demo/apps/accounts/api/src/index.ts",
          "template/fixtures/demo/apps/accounts/api/tests/entry.test.ts",
        ],
        read: () => realTest,
      },
    ),
    [],
  );
});

test("an aliased test import counts as a real test call", () => {
  for (const alias of ["check", "verify", "gate", "spec"]) {
    const called = `import { test as ${alias} } from 'node:test';\n${alias}('fare', () => {});\n`;
    const rebound = `import { test as ${alias} } from "node:test";\nconst run = ${alias};\nrun('fare', () => {});\n`;
    assert.equal(hasRealTestCall(called), true, alias);
    assert.equal(hasRealTestCall(rebound), true, alias);
  }
  const counted =
    "import assert from 'node:assert/strict';\nimport { test as check } from 'node:test';\ncheck('fare', () => { assert.equal(1, 1); });\n";
  assert.deepEqual(
    missingTeamTestProblems(["apps/payments/api/src/index.ts", "apps/payments/api/tests/fare.test.ts"], {
      read: () => counted,
      readBase: () => "",
    }),
    [],
  );
  assert.equal(hasRealTestCall('import { mock as check } from "node:test";\ncheck("fare", () => {});\n'), false);
  assert.equal(hasRealTestCall("function check() {}\ncheck();\n"), false);
  assert.equal(
    hasRealTestCall('import { type test as check } from "node:test";\ncheck("fare", () => {});\n'),
    false,
  );
});

function git(cwd: string, args: readonly string[]): string {
  const result = spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "trio",
      GIT_AUTHOR_EMAIL: "trio@example.com",
      GIT_COMMITTER_NAME: "trio",
      GIT_COMMITTER_EMAIL: "trio@example.com",
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function renameAt99(dir: string, withAssertion: boolean): { base: string; head: string } {
  git(dir, ["init"]);
  mkdirSync(join(dir, "apps/payments/api/src"), { recursive: true });
  mkdirSync(join(dir, "apps/payments/api/tests"), { recursive: true });
  writeFileSync(join(dir, "apps/payments/api/src/index.ts"), 'export const team = "payments";\n');
  const pad = Array.from({ length: 80 }, (_, index) => `// pad ${String(index).padStart(4, "0")} ${"x".repeat(40)}`).join("\n");
  writeFileSync(
    join(dir, "apps/payments/api/tests/fare.test.ts"),
    `import assert from "node:assert/strict";\nimport { test } from "node:test";\n\ntest("fare", () => {\n  assert.equal(1, 1);\n});\n\n${pad}\n`,
  );
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", "base"]);
  const base = git(dir, ["rev-parse", "HEAD"]).trim();
  git(dir, ["mv", "apps/payments/api/tests/fare.test.ts", "apps/payments/api/tests/price.test.ts"]);
  const renamed = readFileSync(join(dir, "apps/payments/api/tests/price.test.ts"), "utf8");
  const next = withAssertion
    ? renamed.replace("assert.equal(1, 1);", "assert.equal(1, 1);\n  assert.equal(2, 2);")
    : renamed.replace("assert.equal(1, 1);", "assert.equal(1, /* same */ 1);");
  writeFileSync(join(dir, "apps/payments/api/tests/price.test.ts"), next);
  writeFileSync(join(dir, "apps/payments/api/src/index.ts"), 'export const team = "payments";\nexport const fare = 1;\n');
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", "rename"]);
  const head = git(dir, ["rev-parse", "HEAD"]).trim();
  const status = git(dir, ["diff", "--name-status", "--find-renames", `${base}...${head}`]);
  assert.match(status, /R099\tapps\/payments\/api\/tests\/fare\.test\.ts\tapps\/payments\/api\/tests\/price\.test\.ts/);
  return { base, head };
}

function runEvidence(dir: string, base: string, head: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", join(root, "platform/gate/src/check-evidence.ts"), dir],
    { cwd: dir, encoding: "utf8", env: { ...process.env, BASE_SHA: base, HEAD_SHA: head } },
  );
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test("a real git 99 percent rename fails evidence without a new assertion", () => {
  const dir = createTempDir("trio-r099-fail-");
  try {
    const { base, head } = renameAt99(dir, false);
    const result = runEvidence(dir, base, head);
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /Fix:/);
    assert.match(result.stderr, /assertion/);
    assert.match(result.stderr, /apps\/payments\/api\/src\/index\.ts/);
  } finally {
    deleteTempDir(dir);
  }
});

test("a real git 99 percent rename passes evidence when it adds an assertion", () => {
  const dir = createTempDir("trio-r099-pass-");
  try {
    const { base, head } = renameAt99(dir, true);
    const result = runEvidence(dir, base, head);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /evidence: ok/);
  } finally {
    deleteTempDir(dir);
  }
});

test("a 99 percent rename without a new assertion does not count", () => {
  const base = "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('fare', () => { assert.equal(1, 1); });\n";
  const renamed = "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('fare', () => { assert.equal(1, /* same */ 1); });\n";
  const parsed = parseNameStatus(
    ["R099\tapps/payments/api/tests/a.test.ts\tapps/payments/api/tests/b.test.ts", "M\tapps/payments/api/src/index.ts"].join("\n"),
  );
  assert.equal(parsed.renameOnly.includes("apps/payments/api/tests/b.test.ts"), false);
  assert.equal(parsed.renames[0]?.score, 99);
  assert.equal(parsed.renames[0]?.from, "apps/payments/api/tests/a.test.ts");
  assert.equal(hasNewAssertion(renamed, base), false);
  const problems = missingTeamTestProblems(["apps/payments/api/src/index.ts", "apps/payments/api/tests/b.test.ts"], {
    read: () => renamed,
    readBase: () => base,
  }).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /apps\/payments\/api\/src\/index\.ts/);
  assert.match(problems, /assertion/);
});

test("a rename that adds an assertion counts", () => {
  const base = "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('fare', () => { assert.equal(1, 1); });\n";
  const next = "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('fare', () => { assert.equal(1, 1); assert.equal(2, 2); });\n";
  assert.equal(hasNewAssertion(next, base), true);
  assert.deepEqual(
    missingTeamTestProblems(["apps/payments/api/src/index.ts", "apps/payments/api/tests/b.test.ts"], {
      read: () => next,
      readBase: () => base,
    }),
    [],
  );
});

test("property: whitespace and comments do not make a new assertion", () => {
  const base = "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('fare', () => { assert.equal(1, 1); });\n";
  for (const gap of [" ", "  ", "\n", "\t", " /* note */ "]) {
    const next = `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('fare', () => { assert.equal(${gap}1,${gap}1); });\n`;
    assert.equal(hasNewAssertion(next, base), false, JSON.stringify(gap));
  }
});

test("a new file with no assertion does not satisfy the base check", () => {
  const problems = missingTeamTestProblems(["apps/payments/api/src/index.ts", "apps/payments/api/tests/fare.test.ts"], {
    read: () => realTest,
    readBase: () => undefined,
  }).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /assertion/);
});

test("a rename-only test change does not count", () => {
  const problems = missingTeamTestProblems(["apps/payments/api/src/index.ts", "apps/payments/api/tests/fare.test.ts"], {
    renameOnly: ["apps/payments/api/tests/fare.test.ts"],
    read: () => realTest,
  }).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /apps\/payments\/api\/src\/index\.ts/);
});

test("name status records a deletion and a pure rename", () => {
  const parsed = parseNameStatus(
    [
      "M\tapps/payments/api/src/index.ts",
      "D\tapps/payments/api/tests/old.test.ts",
      "R100\tapps/payments/api/tests/a.test.ts\tapps/payments/api/tests/b.test.ts",
      "R80\tapps/payments/api/tests/c.test.ts\tapps/payments/api/tests/d.test.ts",
    ].join("\n"),
  );
  assert.deepEqual(parsed.deleted, ["apps/payments/api/tests/old.test.ts"]);
  assert.deepEqual(parsed.renameOnly, ["apps/payments/api/tests/b.test.ts"]);
  assert.ok(parsed.files.includes("apps/payments/api/tests/d.test.ts"));
  assert.equal(parsed.renameOnly.includes("apps/payments/api/tests/d.test.ts"), false);
  assert.equal(parsed.renamedFrom["apps/payments/api/tests/b.test.ts"], "apps/payments/api/tests/a.test.ts");
  assert.equal(parsed.renamedFrom["apps/payments/api/tests/d.test.ts"], "apps/payments/api/tests/c.test.ts");
});

const beforeTest = "import { test } from 'node:test';\ntest('the fare is shown', () => {\n  const fare = 1;\n  if (fare !== 1) throw new Error('fare');\n});\n";
const whitespaceTest = `${beforeTest}   \n\n`;
const commentTest = `// still the same fare\n${beforeTest}`;
const editedTest = beforeTest.replace("const fare = 1;", "const fare = 2;");

function triviaChange(after: string, destination: string): string {
  return missingTeamTestProblems(["apps/payments/api/src/index.ts", destination], {
    read: (path) => (path === destination ? after : undefined),
    previous: (path) => (path === destination ? beforeTest : undefined),
  }).join("\n");
}

test("a rename plus trailing whitespace does not count", () => {
  assert.equal(sameTestContent(beforeTest, whitespaceTest), true);
  const problems = triviaChange(whitespaceTest, "apps/payments/api/tests/fare-next.test.ts");
  assert.match(problems, /Fix:/);
  assert.match(problems, /this change does not add or change a test/);
  assert.match(problems, /apps\/payments\/api\/src\/index\.ts/);
});

test("a rename plus a comment does not count", () => {
  assert.equal(sameTestContent(beforeTest, commentTest), true);
  const problems = triviaChange(commentTest, "apps/payments/api/tests/fare-next.test.ts");
  assert.match(problems, /Fix:/);
  assert.match(problems, /this change does not add or change a test/);
});

test("a comment-only edit to an existing test does not count", () => {
  const inside = beforeTest.replace("const fare = 1;", "const fare = 1; // unchanged");
  assert.equal(sameTestContent(beforeTest, inside), true);
  const problems = triviaChange(inside, "apps/payments/api/tests/fare.test.ts");
  assert.match(problems, /Fix:/);
  assert.match(problems, /this change does not add or change a test/);
});

test("a real edit to a renamed test still counts", () => {
  assert.equal(sameTestContent(beforeTest, editedTest), false);
  assert.deepEqual(
    missingTeamTestProblems(["apps/payments/api/src/index.ts", "apps/payments/api/tests/fare-next.test.ts"], {
      read: () => editedTest,
      previous: () => beforeTest,
    }),
    [],
  );
});

test("an aliased or default import of node:test or @playwright/test counts", () => {
  const accepted = [
    "import { test as check } from 'node:test';\ncheck('fare', () => {});\n",
    "import { it as check } from 'node:test';\ncheck('fare', () => {});\n",
    "import check from 'node:test';\ncheck('fare', () => {});\n",
    "import { test as check } from '@playwright/test';\ncheck('fare', async ({ page }) => {});\n",
    "import check from '@playwright/test';\ncheck('fare', async ({ page }) => {});\n",
    "import { test as check } from 'node:test';\ncheck.only('fare', () => {});\n",
  ];
  for (const sample of accepted) assert.equal(hasRealTestCall(sample), true, sample);
  assert.equal(hasRealTestCall("import { test as check } from 'somewhere';\ncheck('fare', () => {});\n"), false);
  assert.equal(hasRealTestCall("import { test as check } from 'node:test';\ncheck.skip('fare', () => {});\n"), false);
  assert.deepEqual(
    missingTeamTestProblems(["apps/payments/api/src/index.ts", "apps/payments/api/tests/fare.test.ts"], {
      read: () => accepted[0],
    }),
    [],
  );
});

function gitEvidence(edit: (dir: string) => void): string[] {
  const dir = createTempDir("trio-evidence-");
  const git = (args: string[]): string => {
    const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    assert.equal(result.status, 0, `${args.join(" ")}\n${result.stderr}`);
    return result.stdout.trim();
  };
  git(["init", "-b", "main"]);
  git(["config", "user.email", "dev@example.com"]);
  git(["config", "user.name", "Dev"]);
  mkdirSync(join(dir, "apps/payments/api/src"), { recursive: true });
  mkdirSync(join(dir, "apps/payments/api/tests"), { recursive: true });
  writeFileSync(join(dir, "apps/payments/api/src/index.ts"), "export const fare = 1;\n");
  writeFileSync(join(dir, "apps/payments/api/tests/fare.test.ts"), beforeTest);
  git(["add", "."]);
  git(["commit", "-m", "base"]);
  const base = git(["rev-parse", "HEAD"]);
  edit(dir);
  writeFileSync(join(dir, "apps/payments/api/src/index.ts"), "export const fare = 2;\n");
  git(["add", "-A"]);
  git(["commit", "-m", "edit"]);
  const head = git(["rev-parse", "HEAD"]);
  return evidenceProblems(dir, { ...process.env, BASE_SHA: base, HEAD_SHA: head });
}

test("git treats a rename plus whitespace as unchanged", () => {
  const problems = gitEvidence((dir) => {
    const git = spawnSync("git", ["mv", "apps/payments/api/tests/fare.test.ts", "apps/payments/api/tests/fare-next.test.ts"], {
      cwd: dir,
      encoding: "utf8",
    });
    assert.equal(git.status, 0, git.stderr);
    writeFileSync(join(dir, "apps/payments/api/tests/fare-next.test.ts"), whitespaceTest);
  }).join("\n");
  assert.match(problems, /this change does not add or change a test/);
});

test("git treats a rename plus a comment as unchanged", () => {
  const problems = gitEvidence((dir) => {
    const git = spawnSync("git", ["mv", "apps/payments/api/tests/fare.test.ts", "apps/payments/api/tests/fare-next.test.ts"], {
      cwd: dir,
      encoding: "utf8",
    });
    assert.equal(git.status, 0, git.stderr);
    writeFileSync(join(dir, "apps/payments/api/tests/fare-next.test.ts"), commentTest);
  }).join("\n");
  assert.match(problems, /this change does not add or change a test/);
});

test("git treats a comment-only edit as unchanged", () => {
  const problems = gitEvidence((dir) => {
    writeFileSync(join(dir, "apps/payments/api/tests/fare.test.ts"), `// note\n${beforeTest}`);
  }).join("\n");
  assert.match(problems, /this change does not add or change a test/);
});

test("a capital MD spec is a duplicate", () => {
  const problems = duplicateSpecProblems(join(root, "platform/gate/fixtures/case-specs")).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /payments-20261217-09/);
  assert.match(problems, /payments-20261217-09\.MD/);
});

test("specs directly under specs/platform count", () => {
  const problems = duplicateSpecProblems(join(root, "platform/gate/fixtures/platform-specs")).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /payments-20261217-08/);
  assert.match(problems, /specs\/platform\/payments-20261217-08\.md/);
  assert.match(problems, /specs\/platform\/copy\.MD/);
});

test("the engineer brief requires a test when team source changes", () => {
  const brief = readFileSync(join(root, "platform/agent-runtime/briefs/engineer.md"), "utf8");
  assert.match(brief, /apps\/<team>\/api\/src/);
  assert.match(brief, /apps\/<team>\/web\/src/);
  assert.match(brief, /add or change a test/);
  assert.match(brief, /fails the gate/);
});

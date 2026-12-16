import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  duplicateSpecProblems,
  evidenceProblems,
  hasRealTestCall,
  missingTeamTestProblems,
  parseNameStatus,
  sameTestContent,
} from "../src/check-evidence.ts";
import { createTempDir } from "../src/temp-dir.ts";
import { repoRoot } from "../src/repo-root.ts";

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
  assert.match(problems, /apis\/payments\/src\/index\.ts/);
  assert.match(problems, /screens\/payments\/src\/index\.ts/);
  assert.match(problems, /payments/);
  assert.match(problems, /test/);
});

test("a team source change with a test for that team passes", () => {
  assert.deepEqual(missingTeamTestProblems(changed("payments-src-with-test.txt")), []);
});

test("team source under the runtime spike still needs a test", () => {
  const problems = missingTeamTestProblems(changed("spike-src-no-test.txt")).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /spikes\/runtime\/fixtures\/apis\/payments\/src\/index\.ts/);
  assert.match(problems, /spikes\/runtime\/fixtures\/screens\/payments\/src\/index\.ts/);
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
const commentOnly = "// test('the fare is shown', () => {})\n/* it('hidden', () => {}) */\nconst sample = \"test('nope', () => {})\";\n";

test("a deleted test does not count as a changed test", () => {
  const problems = missingTeamTestProblems(
    ["apis/payments/src/index.ts", "apis/payments/tests/fare.test.ts"],
    { deleted: ["apis/payments/tests/fare.test.ts"], read: () => realTest },
  ).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /apis\/payments\/src\/index\.ts/);
  assert.match(problems, /deletes/);
  assert.match(problems, /apis\/payments\/tests\/fare\.test\.ts/);
});

test("a deleted test plus a real new test passes", () => {
  assert.deepEqual(
    missingTeamTestProblems(
      ["apis/payments/src/index.ts", "apis/payments/tests/fare.test.ts", "apis/payments/tests/fare-next.test.ts"],
      {
        deleted: ["apis/payments/tests/fare.test.ts"],
        read: (path) => (path.endsWith("fare-next.test.ts") ? realTest : undefined),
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
    ["screens/payments/src/index.ts", "screens/payments/tests/empty.test.ts"],
    { read: () => commentOnly },
  ).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /screens\/payments\/src\/index\.ts/);
});

test("a file with a real test call counts", () => {
  assert.deepEqual(
    missingTeamTestProblems(["apis/payments/src/index.ts", "apis/payments/tests/fare.test.ts"], { read: () => realTest }),
    [],
  );
});

test("a pure rename of source and its test does not demand a new test", () => {
  assert.deepEqual(
    missingTeamTestProblems(
      [
        "template/fixtures/demo/apis/accounts/src/index.ts",
        "template/fixtures/demo/apis/accounts/tests/entry.test.ts",
      ],
      {
        renameOnly: [
          "template/fixtures/demo/apis/accounts/src/index.ts",
          "template/fixtures/demo/apis/accounts/tests/entry.test.ts",
        ],
        read: () => realTest,
      },
    ),
    [],
  );
});

test("a rename-only test change does not count", () => {
  const problems = missingTeamTestProblems(["apis/payments/src/index.ts", "apis/payments/tests/fare.test.ts"], {
    renameOnly: ["apis/payments/tests/fare.test.ts"],
    read: () => realTest,
  }).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /apis\/payments\/src\/index\.ts/);
});

test("name status records a deletion and a pure rename", () => {
  const parsed = parseNameStatus(
    [
      "M\tapis/payments/src/index.ts",
      "D\tapis/payments/tests/old.test.ts",
      "R100\tapis/payments/tests/a.test.ts\tapis/payments/tests/b.test.ts",
      "R80\tapis/payments/tests/c.test.ts\tapis/payments/tests/d.test.ts",
    ].join("\n"),
  );
  assert.deepEqual(parsed.deleted, ["apis/payments/tests/old.test.ts"]);
  assert.deepEqual(parsed.renameOnly, ["apis/payments/tests/b.test.ts"]);
  assert.ok(parsed.files.includes("apis/payments/tests/d.test.ts"));
  assert.equal(parsed.renameOnly.includes("apis/payments/tests/d.test.ts"), false);
  assert.equal(parsed.renamedFrom["apis/payments/tests/b.test.ts"], "apis/payments/tests/a.test.ts");
  assert.equal(parsed.renamedFrom["apis/payments/tests/d.test.ts"], "apis/payments/tests/c.test.ts");
});

const beforeTest = "import { test } from 'node:test';\ntest('the fare is shown', () => {\n  const fare = 1;\n  if (fare !== 1) throw new Error('fare');\n});\n";
const whitespaceTest = `${beforeTest}   \n\n`;
const commentTest = `// still the same fare\n${beforeTest}`;
const editedTest = beforeTest.replace("const fare = 1;", "const fare = 2;");

function triviaChange(after: string, destination: string): string {
  return missingTeamTestProblems(["apis/payments/src/index.ts", destination], {
    read: (path) => (path === destination ? after : undefined),
    previous: (path) => (path === destination ? beforeTest : undefined),
  }).join("\n");
}

test("a rename plus trailing whitespace does not count", () => {
  assert.equal(sameTestContent(beforeTest, whitespaceTest), true);
  const problems = triviaChange(whitespaceTest, "apis/payments/tests/fare-next.test.ts");
  assert.match(problems, /Fix:/);
  assert.match(problems, /this change does not add or change a test/);
  assert.match(problems, /apis\/payments\/src\/index\.ts/);
});

test("a rename plus a comment does not count", () => {
  assert.equal(sameTestContent(beforeTest, commentTest), true);
  const problems = triviaChange(commentTest, "apis/payments/tests/fare-next.test.ts");
  assert.match(problems, /Fix:/);
  assert.match(problems, /this change does not add or change a test/);
});

test("a comment-only edit to an existing test does not count", () => {
  const inside = beforeTest.replace("const fare = 1;", "const fare = 1; // unchanged");
  assert.equal(sameTestContent(beforeTest, inside), true);
  const problems = triviaChange(inside, "apis/payments/tests/fare.test.ts");
  assert.match(problems, /Fix:/);
  assert.match(problems, /this change does not add or change a test/);
});

test("a real edit to a renamed test still counts", () => {
  assert.equal(sameTestContent(beforeTest, editedTest), false);
  assert.deepEqual(
    missingTeamTestProblems(["apis/payments/src/index.ts", "apis/payments/tests/fare-next.test.ts"], {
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
    missingTeamTestProblems(["apis/payments/src/index.ts", "apis/payments/tests/fare.test.ts"], {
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
  mkdirSync(join(dir, "apis/payments/src"), { recursive: true });
  mkdirSync(join(dir, "apis/payments/tests"), { recursive: true });
  writeFileSync(join(dir, "apis/payments/src/index.ts"), "export const fare = 1;\n");
  writeFileSync(join(dir, "apis/payments/tests/fare.test.ts"), beforeTest);
  git(["add", "."]);
  git(["commit", "-m", "base"]);
  const base = git(["rev-parse", "HEAD"]);
  edit(dir);
  writeFileSync(join(dir, "apis/payments/src/index.ts"), "export const fare = 2;\n");
  git(["add", "-A"]);
  git(["commit", "-m", "edit"]);
  const head = git(["rev-parse", "HEAD"]);
  return evidenceProblems(dir, { ...process.env, BASE_SHA: base, HEAD_SHA: head });
}

test("git treats a rename plus whitespace as unchanged", () => {
  const problems = gitEvidence((dir) => {
    const git = spawnSync("git", ["mv", "apis/payments/tests/fare.test.ts", "apis/payments/tests/fare-next.test.ts"], {
      cwd: dir,
      encoding: "utf8",
    });
    assert.equal(git.status, 0, git.stderr);
    writeFileSync(join(dir, "apis/payments/tests/fare-next.test.ts"), whitespaceTest);
  }).join("\n");
  assert.match(problems, /this change does not add or change a test/);
});

test("git treats a rename plus a comment as unchanged", () => {
  const problems = gitEvidence((dir) => {
    const git = spawnSync("git", ["mv", "apis/payments/tests/fare.test.ts", "apis/payments/tests/fare-next.test.ts"], {
      cwd: dir,
      encoding: "utf8",
    });
    assert.equal(git.status, 0, git.stderr);
    writeFileSync(join(dir, "apis/payments/tests/fare-next.test.ts"), commentTest);
  }).join("\n");
  assert.match(problems, /this change does not add or change a test/);
});

test("git treats a comment-only edit as unchanged", () => {
  const problems = gitEvidence((dir) => {
    writeFileSync(join(dir, "apis/payments/tests/fare.test.ts"), `// note\n${beforeTest}`);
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
  assert.match(brief, /apis\/<team>\/src/);
  assert.match(brief, /screens\/<team>\/src/);
  assert.match(brief, /add or change a test/);
  assert.match(brief, /fails the gate/);
});

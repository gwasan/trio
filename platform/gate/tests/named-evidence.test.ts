import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { namedEvidenceProblems, repoEvidenceProblems } from "../src/check-named-evidence.ts";
import { repoRoot } from "../src/repo-root.ts";
import { createTempDir } from "../src/temp-dir.ts";

const root = repoRoot(import.meta.url);
const head = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const other = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const testPath = "apps/payments/api/tests/refund.test.ts";

function spec(evidence: string): string {
  return `---
identifier: payments-20261217-01
team: payments
checks:
  - { number: 1, says: "The refund screen shows the refused message", test: "${testPath}" }
evidence:
${evidence}
---
Why: Show the refusal.
`;
}

const listed = `
  - { kind: test, ref: "${testPath}" }
  - { kind: screenshot, ref: "payments/refund.png" }
  - { kind: trace, ref: "payments/trace.zip" }
`;

test("named evidence must exist for the head commit", () => {
  const present = new Set([
    `commit:${head}:${testPath}`,
    `commit:${head}:evidence/${head}/payments/refund.png`,
    `disk:evidence/${head}/payments/trace.zip`,
  ]);
  const problems = namedEvidenceProblems(
    [{ path: "specs/payments/payments-20261217-01.md", text: spec(listed) }],
    head,
    (path, commit) => present.has(`commit:${commit}:${path}`) || present.has(`disk:${path}`),
  );
  assert.deepEqual(problems, []);
});

test("a screenshot from another commit does not satisfy the head", () => {
  const present = new Set([
    `commit:${head}:${testPath}`,
    `disk:evidence/${other}/payments/refund.png`,
    `disk:evidence/${other}/payments/trace.zip`,
  ]);
  const problems = namedEvidenceProblems(
    [{ path: "specs/payments/payments-20261217-01.md", text: spec(listed) }],
    head,
    (path, commit) => present.has(`commit:${commit}:${path}`) || present.has(`disk:${path}`),
  ).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, new RegExp(head));
  assert.match(problems, /payments\/refund\.png/);
  assert.doesNotMatch(problems, new RegExp(`evidence/${other}`));
});

test("a spec with checks and no evidence list fails the gate", () => {
  const text = spec(listed).replace(/evidence:\n[\s\S]*?---/, "---");
  const problems = namedEvidenceProblems(
    [{ path: "specs/payments/payments-20261217-01.md", text }],
    head,
    () => true,
  ).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /evidence/);
});

test("the evidence format names test, screenshot, and trace", () => {
  const doc = readDoc();
  assert.match(doc, /kind: test/);
  assert.match(doc, /kind: screenshot/);
  assert.match(doc, /kind: trace/);
  assert.match(doc, /evidence\/<commit>\//);
});

test("the repository evidence list exists for the head commit", () => {
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "platform/gate/src/check-named-evidence.ts"],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /evidence: ok/);
});

function readDoc(): string {
  return readFileSync(join(root, "specs/platform/named-evidence.md"), "utf8");
}

test("a committed spec's evidence is checked at the head sha", () => {
  const dir = createTempDir("trio-evidence-");
  const specDir = join(dir, "specs/payments");
  mkdirSync(specDir, { recursive: true });
  mkdirSync(join(dir, "apps/payments/api/tests"), { recursive: true });
  writeFileSync(
    join(dir, "apps/payments/api/tests/refund.test.ts"),
    `import { test } from "node:test";\ntest("shown", () => {});\n`,
  );
  writeFileSync(join(specDir, "payments-20261217-01.md"), spec(listed));
  const git = (args: string[]) => {
    const result = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, `${args.join(" ")}\n${result.stderr}`);
    return result.stdout.trim();
  };
  git(["init", "-q"]);
  git(["add", "."]);
  git(["-c", "user.email=gate@example.com", "-c", "user.name=gate", "commit", "-qm", "spec"]);
  const sha = git(["rev-parse", "HEAD"]);
  mkdirSync(join(dir, "evidence", sha, "payments"), { recursive: true });
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
  writeFileSync(join(dir, "evidence", sha, "payments/refund.png"), png);
  writeFileSync(join(dir, "evidence", sha, "payments/trace.zip"), zip);
  const env = { ...process.env, HEAD_SHA: sha };
  assert.deepEqual(repoEvidenceProblems(dir, env), []);
  for (const bytes of [Buffer.from("not a png"), Buffer.from(""), Buffer.alloc(0)]) {
    writeFileSync(join(dir, "evidence", sha, "payments/refund.png"), bytes);
    assert.match(repoEvidenceProblems(dir, env).join("\n"), /not a PNG/);
  }
  writeFileSync(join(dir, "evidence", sha, "payments/refund.png"), png);
  for (const bytes of [Buffer.from("not a zip"), Buffer.from(""), Buffer.alloc(0)]) {
    writeFileSync(join(dir, "evidence", sha, "payments/trace.zip"), bytes);
    assert.match(repoEvidenceProblems(dir, env).join("\n"), /not a zip/);
  }
  writeFileSync(join(dir, "evidence", sha, "payments/trace.zip"), zip);
  mkdirSync(join(dir, "evidence", other, "payments"), { recursive: true });
  writeFileSync(join(dir, "evidence", other, "payments/refund.png"), "png");
  spawnSync("rm", ["-f", join(dir, "evidence", sha, "payments/refund.png")]);
  const missing = repoEvidenceProblems(dir, env).join("\n");
  assert.match(missing, /refund\.png/);
  assert.match(missing, new RegExp(sha));
});

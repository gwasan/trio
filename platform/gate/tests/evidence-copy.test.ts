import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { evidenceProblems } from "../src/check-evidence.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";

const original = `import assert from "node:assert/strict";
import { test } from "node:test";
test("pay", () => {
  assert.equal(1, 1);
});
`;

function git(dir: string, args: readonly string[]): string {
  const result = spawnSync("git", ["-c", "user.email=dev@example.com", "-c", "user.name=Trio", ...args], {
    cwd: dir,
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(`${args.join(" ")}\n${result.stderr}`);
  return result.stdout.trim();
}

function commit(dir: string, message: string): string {
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", message]);
  return git(dir, ["rev-parse", "HEAD"]);
}

test("a comment-only copy does not count and a copy that adds an assertion does", () => {
  const dir = createTempDir("trio-copy-");
  try {
    git(dir, ["init", "-b", "main"]);
    mkdirSync(join(dir, "apps/payments/api/src"), { recursive: true });
    mkdirSync(join(dir, "apps/payments/api/tests"), { recursive: true });
    writeFileSync(join(dir, "apps/payments/api/src/index.ts"), "export const team = \"payments\";\n");
    writeFileSync(join(dir, "apps/payments/api/tests/pay.test.ts"), original);
    const base = commit(dir, "base");

    writeFileSync(join(dir, "apps/payments/api/src/index.ts"), "export const team = \"payments\";\nexport const extra = 1;\n");
    writeFileSync(join(dir, "apps/payments/api/tests/pay-copy.test.ts"), `// note\n${original}`);
    const head = commit(dir, "copy");
    const diff = git(dir, ["diff", "--name-status", "--find-renames", "--find-copies-harder", `${base}...${head}`]);
    assert.match(diff, /^C\d+\tapps\/payments\/api\/tests\/pay\.test\.ts\tapps\/payments\/api\/tests\/pay-copy\.test\.ts$/m);
    const commentOnly = evidenceProblems(dir, { ...process.env, BASE_SHA: base, HEAD_SHA: head }).join("\n");
    assert.match(commentOnly, /does not add or change a test/);

    writeFileSync(
      join(dir, "apps/payments/api/tests/pay-copy.test.ts"),
      original.replace("assert.equal(1, 1);", "assert.equal(1, 1);\n  assert.equal(2, 2);"),
    );
    const withAssertion = commit(dir, "assertion");
    const covered = evidenceProblems(dir, { ...process.env, BASE_SHA: base, HEAD_SHA: withAssertion });
    assert.deepEqual(covered, []);
  } finally {
    deleteTempDir(dir);
  }
});

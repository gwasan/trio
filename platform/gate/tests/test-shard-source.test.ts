import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { gateSteps } from "../../../packages/cli/src/gate-steps.ts";
import { repoRoot } from "../src/repo-root.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";
import {
  TEST_SHARD_COUNT,
  TEST_SHARD_EXCLUSIONS,
  ciShardFiles,
  localShardFiles,
  nodeTestFiles,
  shardForFile,
  unlistedShardProblems,
} from "../src/test-shard.ts";

const root = repoRoot(import.meta.url);
const checkScript = "platform/gate/src/check-test-shards.ts";
const runScript = "platform/gate/src/run-test-shards.ts";

function run(script: string, args: readonly string[] = [], cwd = root): { status: number | null; output: string } {
  const result = spawnSync(process.execPath, ["--experimental-strip-types", script, ...args], {
    cwd,
    encoding: "utf8",
  });
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

test("a new unlisted test file fails the check and names the file", () => {
  const dir = createTempDir("trio-unlisted-shard-");
  try {
    writeFileSync(join(dir, "pnpm-workspace.yaml"), "packages: []\n");
    mkdirSync(join(dir, "platform/gate/tests"), { recursive: true });
    writeFileSync(join(dir, "platform/gate/tests/listed.test.ts"), "import { test } from 'node:test';\ntest('ok', () => {});\n");
    mkdirSync(join(dir, "notes"), { recursive: true });
    const stray = "notes/fresh.test.ts";
    writeFileSync(join(dir, stray), "import { test } from 'node:test';\ntest('ok', () => {});\n");
    const problems = unlistedShardProblems(dir).join("\n");
    assert.match(problems, /Fix:/);
    assert.match(problems, /notes\/fresh\.test\.ts/);
  } finally {
    deleteTempDir(dir);
  }
});

test("the CI shard for a file equals its local shard", () => {
  const files = nodeTestFiles(root);
  assert.equal(files.length > 0, true);
  for (const file of files) {
    const local = shardForFile(file, TEST_SHARD_COUNT);
    assert.equal(localShardFiles(root, local).includes(file), true, file);
    assert.equal(ciShardFiles(root, local).includes(file), true, file);
    for (let shard = 1; shard <= TEST_SHARD_COUNT; shard += 1) {
      if (shard === local) continue;
      assert.equal(localShardFiles(root, shard).includes(file), false, file);
      assert.equal(ciShardFiles(root, shard).includes(file), false, file);
    }
  }
});

test("the local command and the CI shards cover the same files", () => {
  const local = new Set<string>();
  const ci = new Set<string>();
  for (let shard = 1; shard <= TEST_SHARD_COUNT; shard += 1) {
    for (const file of localShardFiles(root, shard)) local.add(file);
    for (const file of ciShardFiles(root, shard)) ci.add(file);
  }
  assert.equal(local.size, ci.size);
  assert.deepEqual([...local].sort(), [...ci].sort());
  assert.deepEqual([...local].sort(), nodeTestFiles(root));
});

test("the completeness check passes on this tree", () => {
  assert.deepEqual(unlistedShardProblems(root), []);
  const result = run(checkScript);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /test-shards: ok/);
});

test("the CI tests jobs and the local command read the shard source", () => {
  const workflow = readFileSync(join(root, ".github/workflows/gate.yml"), "utf8");
  const runner = readFileSync(join(root, "platform/gate/src/run-tests.ts"), "utf8");
  const local = readFileSync(join(root, runScript), "utf8");
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  assert.match(runner, /from "\.\/test-shard\.ts"/);
  assert.match(runner, /nodeTestFiles\(/);
  assert.doesNotMatch(runner, /apps\/\*\*\/api\/tests/);
  assert.doesNotMatch(workflow, /\*\*\/\*\.test\.ts/);
  assert.doesNotMatch(local, /\*\*\/\*\.test\.ts/);
  assert.match(pkg.scripts["test:shards"] ?? "", /run-test-shards\.ts/);
  assert.match(pkg.scripts["test-shards"] ?? "", /check-test-shards\.ts/);
  assert.equal(
    gateSteps.some((step) => step.name === "test-shards" && step.args.includes(checkScript)),
    true,
  );
  assert.match(workflow, /TRIO_GATE_STEPS: [^\n]*test-shards/);
  assert.match(workflow, /shard: \[1, 2, 3, 4\]/);
});

test("every exclusion has a reason", () => {
  for (const entry of TEST_SHARD_EXCLUSIONS) {
    assert.equal(entry.reason.trim() !== "", true, entry.path);
  }
});

test("the local shard command lists counts and can name one shard", () => {
  const listed = run(runScript, ["--list"]);
  assert.equal(listed.status, 0, listed.output);
  assert.match(listed.output, /local: \d+/);
  assert.match(listed.output, /ci: \d+/);
  const local = /local: (\d+)/.exec(listed.output)?.[1];
  const ci = /ci: (\d+)/.exec(listed.output)?.[1];
  assert.equal(local, ci);
  assert.equal(Number(local), nodeTestFiles(root).length);
  const one = run(runScript, ["--list", "--shard", "2"]);
  assert.equal(one.status, 0, one.output);
  assert.match(one.output, /shard 2\/4:/);
  const bad = run(runScript, ["--shard", "9"]);
  assert.notEqual(bad.status, 0);
  assert.match(bad.output, /Fix:/);
});

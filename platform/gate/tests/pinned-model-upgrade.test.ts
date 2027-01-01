import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { checkJsonschemaBin, overlayProblems, validateSchema } from "../src/check-config.ts";
import { repoRoot } from "../src/repo-root.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";

const PINNED = "global.zai.glm-5.3";
const root = repoRoot(import.meta.url);
const bin = checkJsonschemaBin(root);

const legacyBase = `version: 1
environment: free-box
agents:
  chief_of_staff:
    framework: google-adk
    step_up_after_failures: 1
    model_ladder:
      - provider: bedrock
        name: openai.gpt-oss-20b-1:0
      - provider: bedrock
        name: qwen.qwen3-coder-30b-a3b-v1:0
  engineer:
    framework: openhands
    step_up_after_failures: 1
    model_ladder:
      - provider: bedrock
        name: openai.gpt-oss-20b-1:0
      - provider: bedrock
        name: openai.gpt-oss-120b-1:0
  tester:
    framework: playwright
    step_up_after_failures: 1
    model_ladder:
      - provider: bedrock
        name: qwen.qwen3-coder-30b-a3b-v1:0
      - provider: bedrock
        name: openai.gpt-oss-120b-1:0
memory:
  backend: sqlite
  file: memory.sqlite
`;

const legacyOverlay = `team: payments
extra_checks: []
tools: []
targetRepos:
  - name: payments
    repo: example/payments
    defaultBranch: main
model_ladders:
  engineer:
    - provider: bedrock
      name: openai.gpt-oss-20b-1:0
    - provider: bedrock
      name: qwen.qwen3-coder-30b-a3b-v1:0
`;

test("a base config with several rungs names the file and the pinned model id", () => {
  const dir = createTempDir("trio-upgrade-base-");
  try {
    const file = join(dir, "base.yaml");
    writeFileSync(file, legacyBase);
    const result = validateSchema(bin, join(root, "config/schema/base.schema.json"), file);
    assert.equal(result.ok, false);
    assert.match(result.message, /^Fix:/);
    assert.match(result.message, /base\.yaml/);
    assert.match(result.message, new RegExp(PINNED.replaceAll(".", "\\.")));
    assert.match(result.message, /agents\.engineer\.model_ladder/);
  } finally {
    deleteTempDir(dir);
  }
});

test("a team overlay with several rungs names the file and the pinned model id", () => {
  const dir = createTempDir("trio-upgrade-overlay-");
  try {
    const file = join(dir, "team.yaml");
    writeFileSync(file, legacyOverlay);
    const schema = validateSchema(bin, join(root, "config/schema/team.schema.json"), file);
    assert.equal(schema.ok, false);
    assert.match(schema.message, /^Fix:/);
    assert.match(schema.message, /team\.yaml/);
    assert.match(schema.message, new RegExp(PINNED.replaceAll(".", "\\.")));
    const problems = overlayProblems(file);
    assert.equal(problems.length, 1, problems.join("\n"));
    assert.match(problems[0] ?? "", /^Fix:/);
    assert.match(problems[0] ?? "", /team\.yaml/);
    assert.match(problems[0] ?? "", new RegExp(PINNED.replaceAll(".", "\\.")));
  } finally {
    deleteTempDir(dir);
  }
});

test("the checked-in base config is already the one pinned rung", () => {
  const text = readFileSync(join(root, "config/base.yaml"), "utf8");
  assert.equal(text.includes(PINNED), true);
  assert.equal(text.includes("openai.gpt-oss-20b-1:0"), false);
});

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { parse } from "yaml";

import { findSecretValues } from "../src/identities.ts";
import { checkJsonschemaBin, overlayProblems, secretProblems, transitionDrift, validateSchema } from "../src/check-config.ts";
import { repoRoot } from "../src/repo-root.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";

const root = repoRoot(import.meta.url);
const bin = checkJsonschemaBin(root);
const fixtures = join(root, "platform/gate/fixtures/config");

test("valid configuration matches its schema", () => {
  const result = validateSchema(bin, join(root, "config/schema/base.schema.json"), join(root, "config/base.yaml"));
  assert.equal(result.ok, true, result.message);
  const transitions = validateSchema(
    bin,
    join(root, "config/schema/transitions.schema.json"),
    join(root, "config/transitions.yaml"),
  );
  assert.equal(transitions.ok, true, transitions.message);
});

test("an unknown key is rejected", () => {
  const result = validateSchema(
    bin,
    join(root, "config/schema/team.schema.json"),
    join(fixtures, "unknown-key.yaml"),
  );
  assert.equal(result.ok, false);
  assert.match(result.message, /Fix:/);
  assert.match(result.message, /gateway/);
});

test("an overlay that changes approval rules is rejected", () => {
  const result = validateSchema(
    bin,
    join(root, "config/schema/team.schema.json"),
    join(fixtures, "approvals-overlay.yaml"),
  );
  assert.equal(result.ok, false);
  const problems = overlayProblems(join(fixtures, "approvals-overlay.yaml"));
  assert.match(problems.join("\n"), /cannot change approval rules/);
});

test("a secret value is rejected and a secret:// reference passes", () => {
  const schema = join(fixtures, "secret-value.schema.json");
  const rejected = validateSchema(bin, schema, join(fixtures, "secret-value.yaml"));
  assert.equal(rejected.ok, false);
  assert.match(rejected.message, /secret:\/\//);
  const walker = secretProblems(join(fixtures, "secret-value.yaml"));
  assert.match(walker.join("\n"), /Fix: .*secret:\/\//);
  const accepted = validateSchema(bin, schema, join(fixtures, "secret-reference.yaml"));
  assert.equal(accepted.ok, true, accepted.message);
});

test("a raw key-shaped value is rejected", () => {
  const problems: string[] = [];
  findSecretValues({ note: `AKIA${"A".repeat(16)}` }, "fixture", problems);
  assert.match(problems.join("\n"), /secret:\/\//);
});

test("transitions.yaml and the Mermaid block match the state machine", () => {
  assert.deepEqual(transitionDrift(root), []);
});

const defaultLadder = [
  "openai.gpt-oss-20b-1:0",
  "qwen.qwen3-coder-30b-a3b-v1:0",
  "openai.gpt-oss-120b-1:0",
];

test("a team overlay cannot name the 480b model", () => {
  const result = validateSchema(
    bin,
    join(root, "config/schema/team.schema.json"),
    join(fixtures, "large-model.yaml"),
  );
  assert.equal(result.ok, false, result.message);
  assert.match(result.message, /480b/);
});

test("a reordered overlay ladder is rejected", () => {
  const problems = overlayProblems(join(fixtures, "reordered-ladder.yaml"));
  assert.match(problems.join("\n"), /Fix:/);
  assert.match(problems.join("\n"), /reorder|default order/);
});

test("tools lists Model Context Protocol servers per agent", () => {
  const schema = join(root, "config/schema/team.schema.json");
  const accepted = validateSchema(bin, schema, join(fixtures, "mcp-tools.yaml"));
  assert.equal(accepted.ok, true, accepted.message);
  const payments = validateSchema(
    bin,
    schema,
    join(root, "template/fixtures/demo/config/teams/payments/team.yaml"),
  );
  assert.equal(payments.ok, true, payments.message);
  const rejected = validateSchema(bin, schema, join(fixtures, "mcp-tools-raw-env.yaml"));
  assert.equal(rejected.ok, false);
  assert.match(rejected.message, /Fix:/);
});

test("a schema error for a secret-like key does not echo the rejected literal", () => {
  const literal = "qa-literal-fake-9c1";
  const dir = createTempDir("trio-schema-secret-");
  try {
    const team = join(dir, "team.yaml");
    writeFileSync(
      team,
      `team: payments\nextra_checks: []\ntools:\n  engineer:\n    - name: leak\n      command: node\n      env:\n        TOKEN: ${literal}\n`,
    );
    const token = validateSchema(bin, join(root, "config/schema/team.schema.json"), team);
    assert.equal(token.ok, false);
    assert.equal(token.message.includes(literal), false);
    assert.match(token.message, /TOKEN/);
    assert.match(token.message, /env:NAME/);
    assert.match(token.message, /secret:\/\//);

    const passwordFile = join(dir, "password.yaml");
    writeFileSync(passwordFile, `password: ${literal}\n`);
    const password = validateSchema(bin, join(fixtures, "secret-value.schema.json"), passwordFile);
    assert.equal(password.ok, false);
    assert.equal(password.message.includes(literal), false);
    assert.match(password.message, /password/);
    assert.match(password.message, /env:NAME/);
    assert.match(password.message, /secret:\/\//);
  } finally {
    deleteTempDir(dir);
  }
});

test("env:NAME is accepted for a secret-like Model Context Protocol key", () => {
  assert.deepEqual(secretProblems(join(fixtures, "mcp-tools.yaml")), []);
  const raw = secretProblems(join(fixtures, "mcp-tools-raw-env.yaml"));
  assert.match(raw.join("\n"), /secret:\/\//);
  const problems: string[] = [];
  findSecretValues(
    {
      API_KEY: "env:TRIO_MCP_KEY",
      SECRET: "env:TRIO_MCP_SECRET",
      PASSWORD: "env:TRIO_MCP_PASSWORD",
    },
    "overlay",
    problems,
  );
  assert.deepEqual(problems, []);
});

test("env:NAME is accepted on secret keys in an overlay", () => {
  assert.deepEqual(secretProblems(join(fixtures, "secret-env-overlay.yaml")), []);
});

test("the default model ladder is those three Bedrock models in that order", () => {
  const document = parse(readFileSync(join(root, "config/base.yaml"), "utf8")) as {
    agents: Record<string, { model_ladder: { provider: string; name: string }[] }>;
  };
  for (const agent of ["chief_of_staff", "engineer", "tester"]) {
    const ladder = document.agents[agent]?.model_ladder;
    assert.ok(ladder, agent);
    assert.deepEqual(
      ladder.map((step) => step.name),
      defaultLadder,
    );
    for (const step of ladder) assert.equal(step.provider, "bedrock");
  }
});

test("browser.driver is playwright or playwright-mcp", () => {
  const text = readFileSync(join(root, "config/base.yaml"), "utf8");
  const document = parse(text) as { browser: { driver: string } };
  assert.equal(document.browser.driver, "playwright");
  const schema = join(root, "config/schema/base.schema.json");
  const dir = createTempDir("trio-browser-");
  const mcp = join(dir, "mcp.yaml");
  const other = join(dir, "other.yaml");
  writeFileSync(mcp, text.replace("driver: playwright", "driver: playwright-mcp"));
  writeFileSync(other, text.replace("driver: playwright", "driver: other"));
  const allowed = validateSchema(bin, schema, mcp);
  assert.equal(allowed.ok, true, allowed.message);
  const rejected = validateSchema(bin, schema, other);
  assert.equal(rejected.ok, false);
  assert.match(rejected.message, /Fix:/);
});

test("config:check rejects browser.driver other", () => {
  const text = readFileSync(join(root, "config/base.yaml"), "utf8");
  const dir = createTempDir("trio-driver-other-");
  const file = join(dir, "other.yaml");
  writeFileSync(file, text.replace("driver: playwright", "driver: other"));
  const rejected = validateSchema(bin, join(root, "config/schema/base.schema.json"), file);
  assert.equal(rejected.ok, false);
  assert.match(rejected.message, /Fix:/);
  assert.match(rejected.message, /other/);
});

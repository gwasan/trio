import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import fc from "fast-check";

import { parse } from "yaml";

import { findSecretValues } from "../src/identities.ts";
import {
  adapterEnumProblems,
  checkJsonschemaBin,
  overlayProblems,
  secretProblems,
  transitionDrift,
  unregisteredProviderProblems,
  validateSchema,
} from "../src/check-config.ts";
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
  assert.match(result.message, /unknown key #1 under the document/);
  assert.equal(result.message.includes("gateway"), false);
  assert.equal(result.message.includes("litellm"), false);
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
  assert.equal(result.message.includes("480b"), false);
  assert.match(result.message, /model_ladders\.engineer\[0\]\.name/);
  assert.match(result.message, /Fix:/);
});

test("a team overlay must list at least one target repository", () => {
  const schema = join(root, "config/schema/team.schema.json");
  const dir = createTempDir("trio-target-repos-");
  try {
    const missing = join(dir, "missing.yaml");
    writeFileSync(missing, "team: payments\nextra_checks: []\ntools: []\n");
    const rejected = validateSchema(bin, schema, missing);
    assert.equal(rejected.ok, false, rejected.message);
    assert.match(rejected.message, /targetRepos/);
    const accepted = validateSchema(
      bin,
      schema,
      join(root, "template/fixtures/demo/config/teams/payments/team.yaml"),
    );
    assert.equal(accepted.ok, true, accepted.message);
  } finally {
    deleteTempDir(dir);
  }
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
      `team: payments\nextra_checks: []\ntools:\n  engineer:\n    - name: leak\n      command: node\n      env:\n        TOKEN: ${literal}\ntargetRepos:\n  - name: payments\n    repo: example/payments\n    defaultBranch: main\n`,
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

test("a registered provider is accepted and an unknown one is refused without echoing it", () => {
  const text = readFileSync(join(root, "config/base.yaml"), "utf8");
  const schema = join(root, "config/schema/base.schema.json");
  const dir = createTempDir("trio-provider-");
  try {
    const registered = join(dir, "registered.yaml");
    writeFileSync(
      registered,
      `${text.replaceAll("provider: bedrock", "provider: local")}\nproviders:\n  local:\n    adapter: openai-compatible\n    base_url: http://127.0.0.1:9/v1\n    api_key: env:TRIO_LOCAL_API_KEY\n`,
    );
    const allowed = validateSchema(bin, schema, registered);
    assert.equal(allowed.ok, true, allowed.message);
    const parsed = parse(readFileSync(registered, "utf8")) as unknown;
    assert.deepEqual(unregisteredProviderProblems(parsed).problems, []);

    const word = "nope";
    const missing = join(dir, "missing.yaml");
    writeFileSync(missing, text.replace("provider: bedrock", `provider: ${word}`));
    const refused = unregisteredProviderProblems(parse(readFileSync(missing, "utf8"))).problems.join("\n");
    assert.match(refused, /agents\.chief_of_staff\.model_ladder\[0\]\.provider is not a registered adapter/);
    assert.equal(refused.includes(word), false);

    const other = ["me", "m0"].join("");
    const backend = join(dir, "backend.yaml");
    writeFileSync(backend, text.replace("backend: sqlite", `backend: ${other}`));
    const rejected = validateSchema(bin, schema, backend);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.message.includes(other), false);
    assert.match(rejected.message, /memory\.backend/);
    assert.match(rejected.message, /sqlite is the only supported value/);
  } finally {
    deleteTempDir(dir);
  }
});

test("the schema adapter enum is the registry list", () => {
  for (const relative of ["config/schema/base.schema.json", "config/schema/team.schema.json"]) {
    const schema = JSON.parse(readFileSync(join(root, relative), "utf8")) as unknown;
    assert.deepEqual(adapterEnumProblems(schema), []);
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
  const dir = createTempDir("trio-driver-");
  const file = join(dir, "driver.yaml");
  writeFileSync(file, text.replace("driver: playwright", "driver: other"));
  const rejected = validateSchema(bin, join(root, "config/schema/base.schema.json"), file);
  assert.equal(rejected.ok, false);
  assert.match(rejected.message, /Fix:/);
  assert.equal(rejected.message.includes("other"), false);
  assert.match(rejected.message, /browser\.driver/);
});

const planted = "sk-PLANTED-123456";
const secretNames = ["password", "passwd", "secret", "token", "api_key", "apikey", "access_key", "credential", "private_key"] as const;

function teamTools(env: Record<string, string>): string {
  const lines = Object.entries(env).map(([key, value]) => `        ${key}: ${JSON.stringify(value)}`);
  return `team: payments\nextra_checks: []\ntools:\n  engineer:\n    - name: docs\n      command: node\n      env:\n${lines.join("\n")}\ntargetRepos:\n  - name: payments\n    repo: example/payments\n    defaultBranch: main\n`;
}

function assertHidden(result: { ok: boolean; message: string }, value: string, path: string): void {
  assert.equal(result.ok, false);
  assert.equal(result.message.includes(value), false);
  assert.match(result.message, new RegExp(path.replaceAll(".", "\\.").replaceAll("[", "\\[").replaceAll("]", "\\]")));
  assert.match(result.message, /secret:\/\/ or env:NAME/);
}

test("schema errors hide planted values at team passwords, ordinary keys, and secret-named keys", () => {
  const dir = createTempDir("trio-planted-");
  try {
    const base = readFileSync(join(root, "config/base.yaml"), "utf8").replace(
      "payments: secret://team-payments-password",
      `payments: ${planted}`,
    );
    const baseFile = join(dir, "base.yaml");
    writeFileSync(baseFile, base);
    const passwords = validateSchema(bin, join(root, "config/schema/base.schema.json"), baseFile);
    assertHidden(passwords, planted, "secrets.team_passwords.payments");

    const env: Record<string, string> = { LOG_LEVEL: planted };
    for (const name of secretNames) env[name.toUpperCase()] = planted;
    const team = join(dir, "team.yaml");
    writeFileSync(team, teamTools(env));
    const tools = validateSchema(bin, join(root, "config/schema/team.schema.json"), team);
    assert.equal(tools.ok, false);
    assert.equal(tools.message.includes(planted), false);
    assert.match(tools.message, /LOG_LEVEL/);
    for (const name of secretNames) assert.match(tools.message, new RegExp(name.toUpperCase()));
    assert.match(tools.message, /secret:\/\/ or env:NAME/);
  } finally {
    deleteTempDir(dir);
  }
});

test("config:check hides a planted overlay value and accepts env:NAME", () => {
  const accepted = stageOverlay(createTempDir("trio-config-ok-"), { TOKEN: "env:TEAM_TOKEN", LOG_LEVEL: "env:LOG_LEVEL" });
  const rejected = stageOverlay(createTempDir("trio-config-bad-"), { TOKEN: planted, LOG_LEVEL: planted });
  const badBase = readFileSync(join(rejected, "config/base.yaml"), "utf8").replace(
    "payments: secret://team-payments-password",
    `payments: ${planted}`,
  );
  writeFileSync(join(rejected, "config/base.yaml"), badBase);
  try {
    const ok = spawnSync("pnpm", ["config:check", "--", accepted], { cwd: root, encoding: "utf8" });
    assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
    const bad = spawnSync("pnpm", ["config:check", "--", rejected], { cwd: root, encoding: "utf8" });
    const output = `${bad.stdout}\n${bad.stderr}`;
    assert.notEqual(bad.status, 0, output);
    assert.equal(output.includes(planted), false);
    assert.match(output, /secrets\.team_passwords\.payments/);
    assert.match(output, /secret:\/\/ or env:NAME/);
  } finally {
    deleteTempDir(accepted);
    deleteTempDir(rejected);
  }
});

test("schema errors never print a random config value", () => {
  fc.assert(
    fc.property(
      fc.constantFrom("team-password", "ordinary-env", "secret-key"),
      fc.constantFrom(...secretNames),
      fc.stringMatching(/^[A-Za-z0-9]{1,16}$/),
      (where, key, suffix) => {
        const value = `sk-PLANTED-${suffix}`;
        const dir = createTempDir("trio-prop-");
        try {
          const file = join(dir, "config.yaml");
          if (where === "team-password") {
            const base = readFileSync(join(root, "config/base.yaml"), "utf8").replace(
              "payments: secret://team-payments-password",
              `payments: ${JSON.stringify(value)}`,
            );
            writeFileSync(file, base);
            const result = validateSchema(bin, join(root, "config/schema/base.schema.json"), file);
            assert.equal(result.message.includes(value), false);
          } else {
            const envName = where === "ordinary-env" ? "LOG_LEVEL" : key.toUpperCase();
            writeFileSync(file, teamTools({ [envName]: value }));
            const result = validateSchema(bin, join(root, "config/schema/team.schema.json"), file);
            assert.equal(result.ok, false);
            assert.equal(result.message.includes(value), false);
          }
        } finally {
          deleteTempDir(dir);
        }
      },
    ),
    { seed: 20261216, numRuns: 100 },
  );
});

function stageOverlay(dir: string, env: Record<string, string>): string {
  cpSync(join(root, "config"), join(dir, "config"), { recursive: true });
  mkdirSync(join(dir, "specs/platform"), { recursive: true });
  cpSync(
    join(root, "specs/platform/2026-12-16-prototype-design.md"),
    join(dir, "specs/platform/2026-12-16-prototype-design.md"),
  );
  const team = join(dir, "config/teams/payments");
  mkdirSync(team, { recursive: true });
  writeFileSync(join(team, "team.yaml"), teamTools(env));
  writeFileSync(join(team, "routines.yaml"), "team: payments\nroutines: []\n");
  return dir;
}

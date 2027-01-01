import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { parse, stringify } from "yaml";

import { checkJsonschemaBin, overlayProblems, validateSchema } from "../src/check-config.ts";
import { pinnedModelProblems } from "../src/check-pinned-model.ts";
import { repoRoot } from "../src/repo-root.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";

const PINNED = "global.zai.glm-5.3";
const OVERRIDE = "global.moonshotai.kimi-k3";
const ROLES = ["chief_of_staff", "engineer", "tester"] as const;

type Rung = { provider: string; name: string };
type Base = { agents: Record<string, { model_ladder: Rung[]; fallback?: Rung[] }> };

const root = repoRoot(import.meta.url);
const bin = checkJsonschemaBin(root);
const pinnedRung: Rung = { provider: "bedrock", name: PINNED };
const overrideRung: Rung = { provider: "bedrock", name: OVERRIDE };

function readBase(): Base {
  return parse(readFileSync(join(root, "config/base.yaml"), "utf8")) as Base;
}

function agentOf(document: Base, role: string): { model_ladder: Rung[]; fallback?: Rung[] } {
  const agent = document.agents[role];
  assert.ok(agent, role);
  return agent;
}

function withFile<T>(document: unknown, run: (file: string) => T): T {
  const dir = createTempDir("trio-pinned-config-");
  try {
    const file = join(dir, "team.yaml");
    writeFileSync(file, stringify(document));
    return run(file);
  } finally {
    deleteTempDir(dir);
  }
}

function baseSchema(document: unknown): { ok: boolean; message: string } {
  return withFile(document, (file) => validateSchema(bin, join(root, "config/schema/base.schema.json"), file));
}

function overlay(rungs: readonly Rung[]): Record<string, unknown> {
  return {
    team: "payments",
    extra_checks: [],
    tools: [],
    targetRepos: [{ name: "payments", repo: "example/payments", defaultBranch: "main" }],
    model_ladders: { engineer: rungs },
  };
}

test("the checked-in config resolves every role to the one pinned id", () => {
  assert.deepEqual(pinnedModelProblems(root), []);
  const base = readBase();
  for (const role of ROLES) assert.deepEqual(agentOf(base, role).model_ladder, [pinnedRung], role);
});

test("the repository and the app template each list only the pinned id", () => {
  for (const file of ["trio.config.yaml", "template/app/trio.config.yaml"]) {
    const document = parse(readFileSync(join(root, file), "utf8")) as { models: string[] };
    assert.deepEqual(document.models, [PINNED], file);
  }
});

test("the base schema accepts one rung and rejects a second rung for every role", () => {
  for (const role of ROLES) {
    const single = readBase();
    agentOf(single, role).model_ladder = [pinnedRung];
    const accepted = baseSchema(single);
    assert.equal(accepted.ok, true, accepted.message);

    const double = readBase();
    agentOf(double, role).model_ladder = [pinnedRung, overrideRung];
    const rejected = baseSchema(double);
    assert.equal(rejected.ok, false, role);
    assert.match(rejected.message, new RegExp("agents\\." + role + "\\.model_ladder"));
  }
});

test("the base schema rejects a fallback model in config", () => {
  for (const role of ROLES) {
    const document = readBase();
    agentOf(document, role).fallback = [overrideRung];
    const rejected = baseSchema(document);
    assert.equal(rejected.ok, false, role);
    assert.match(rejected.message, /fallback/);
  }
});

test("the team overlay schema rejects a second rung", () => {
  const schema = join(root, "config/schema/team.schema.json");
  const accepted = withFile(overlay([pinnedRung]), (file) => validateSchema(bin, schema, file));
  assert.equal(accepted.ok, true, accepted.message);
  const rejected = withFile(overlay([pinnedRung, overrideRung]), (file) => validateSchema(bin, schema, file));
  assert.equal(rejected.ok, false);
  assert.match(rejected.message, /model_ladders\.engineer/);
});

test("a team overlay may repeat the pinned id and may not name another model", () => {
  assert.deepEqual(withFile(overlay([pinnedRung]), overlayProblems), []);
  for (const rungs of [[overrideRung], [pinnedRung, overrideRung], [{ provider: "bedrock", name: "openai.gpt-oss-20b-1:0" }]]) {
    const problems = withFile(overlay(rungs), overlayProblems);
    assert.equal(problems.length, 1, problems.join("\n"));
    assert.match(problems[0] ?? "", /model_ladders\.engineer/);
  }
});

test("the spike runtime config and the Helm model use the same pinned id", () => {
  const spike = parse(readFileSync(join(root, "spikes/runtime/config/base.yaml"), "utf8")) as {
    agents: Record<string, { model_ladder: Rung[] }>;
    bedrock: { prices: Record<string, { input_per_million: number; output_per_million: number }> };
  };
  for (const role of ROLES) assert.deepEqual(spike.agents[role]?.model_ladder, [pinnedRung], role);
  assert.deepEqual(spike.bedrock.prices[PINNED], { input_per_million: 1.68, output_per_million: 5.28 });
  const helm = parse(readFileSync(join(root, "deploy/helm/trio/values.yaml"), "utf8")) as { provider: { model: string } };
  assert.equal(helm.provider.model, PINNED);
  assert.deepEqual(pinnedModelProblems(root), []);
});

test("the pinned model check fails when the spike runtime config names another model", () => {
  const dir = createTempDir("trio-pinned-spike-");
  try {
    mkdirSync(join(dir, "config"), { recursive: true });
    mkdirSync(join(dir, "spikes/runtime/config"), { recursive: true });
    cpSync(join(root, "trio.config.yaml"), join(dir, "trio.config.yaml"));
    cpSync(join(root, "config/base.yaml"), join(dir, "config/base.yaml"));
    writeFileSync(
      join(dir, "spikes/runtime/config/base.yaml"),
      "agents:\n  engineer:\n    model_ladder:\n      - provider: bedrock\n        name: " + OVERRIDE + "\n",
    );
    const problems = pinnedModelProblems(dir);
    assert.equal(problems.length > 0, true, problems.join("\n"));
    assert.match(problems.join("\n"), /spikes\.runtime\.agents\.engineer/);
    assert.match(problems.join("\n"), /global\.zai\.glm-5\.3/);
  } finally {
    deleteTempDir(dir);
  }
});

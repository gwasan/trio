import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { parse } from "yaml";

import { checkJsonschemaBin, validateSchema } from "../src/check-config.ts";
import { pinnedModelLifecycle } from "../src/check-pinned-model.ts";
import { repoRoot } from "../src/repo-root.ts";

const root = repoRoot(import.meta.url);
const SOURCE = "https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-zai-glm-5-3.html";

function day(iso: string): Date {
  return new Date(iso + "T00:00:00Z");
}

test("the pin config records the GLM 5.3 end-of-life date and its model card", () => {
  const base = parse(readFileSync(join(root, "config/base.yaml"), "utf8")) as {
    pinned_model?: { id?: string; end_of_life?: string; end_of_life_source?: string };
  };
  assert.equal(base.pinned_model?.id, "global.zai.glm-5.3");
  assert.equal(base.pinned_model?.end_of_life, "2027-01-30");
  assert.equal(base.pinned_model?.end_of_life_source, SOURCE);
  const schema = validateSchema(
    checkJsonschemaBin(root),
    join(root, "config/schema/base.schema.json"),
    join(root, "config/base.yaml"),
  );
  assert.equal(schema.ok, true, schema.message);
});

test("the pinned model check is silent more than 30 days before end of life", () => {
  const result = pinnedModelLifecycle(root, day("2026-12-30"));
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.problems, []);
});

test("the pinned model check warns from 30 days before end of life", () => {
  const result = pinnedModelLifecycle(root, day("2026-12-31"));
  assert.equal(result.problems.length, 0, result.problems.join("\n"));
  assert.equal(result.warnings.length, 1, result.warnings.join("\n"));
  assert.match(result.warnings[0] ?? "", /2027-01-30/);
  assert.match(result.warnings[0] ?? "", /#311/);
  const today = pinnedModelLifecycle(root, day("2027-01-01"));
  assert.equal(today.problems.length, 0, today.problems.join("\n"));
  assert.equal(today.warnings.length, 1, today.warnings.join("\n"));
});

test("the pinned model check fails from 14 days before end of life with a Fix that names the re-pin", () => {
  const result = pinnedModelLifecycle(root, day("2027-01-16"));
  assert.equal(result.warnings.length, 0, result.warnings.join("\n"));
  assert.equal(result.problems.length, 1, result.problems.join("\n"));
  assert.match(result.problems[0] ?? "", /^Fix:/);
  assert.match(result.problems[0] ?? "", /re-pin/i);
  assert.match(result.problems[0] ?? "", /#311/);
  assert.match(result.problems[0] ?? "", /2027-01-30/);
  assert.match(result.problems[0] ?? "", /global\.zai\.glm-5\.3/);
});

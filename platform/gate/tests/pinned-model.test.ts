import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { pinnedModelProblems } from "../src/check-pinned-model.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";

const PINNED = "global.zai.glm-5.3";

function writePinnedRepo(root: string, options: {
  readonly pinned?: string;
  readonly engineer?: string;
  readonly tester?: string;
  readonly chat?: string;
  readonly extraEngineerRung?: string;
  readonly models?: readonly string[];
  readonly roleEngineer?: string;
} = {}): void {
  const pinned = options.pinned ?? PINNED;
  const engineer = options.engineer ?? pinned;
  const tester = options.tester ?? pinned;
  const chat = options.chat ?? pinned;
  mkdirSync(join(root, "config", "teams", "orders"), { recursive: true });
  writeFileSync(join(root, "config", "base.yaml"), [
    "pinned_model:",
    "  id: " + pinned,
    "  end_of_life: \"2099-01-01\"",
    "  end_of_life_source: https://example.invalid/model-card",
    "agents:",
    "  chief_of_staff:",
    "    model_ladder:",
    "      - provider: bedrock",
    "        name: " + chat,
    "  engineer:",
    "    model_ladder:",
    "      - provider: bedrock",
    "        name: " + engineer,
    ...(options.extraEngineerRung === undefined ? [] : [
      "      - provider: bedrock",
      "        name: " + options.extraEngineerRung,
    ]),
    "  tester:",
    "    model_ladder:",
    "      - provider: bedrock",
    "        name: " + tester,
    "",
  ].join("\n"));
  writeFileSync(join(root, "config", "teams", "orders", "team.yaml"), "team: orders\n");
  writeFileSync(join(root, "trio.config.yaml"), [
    "models:",
    ...(options.models ?? [pinned]).map((id) => "  - " + id),
    ...(options.roleEngineer === undefined ? [] : [
      "role_models:",
      "  engineer: " + options.roleEngineer,
    ]),
    "",
  ].join("\n"));
}

test("every model role that resolves to the same pinned id passes", () => {
  const root = createTempDir("trio-pinned-ok-");
  try {
    writePinnedRepo(root);
    assert.deepEqual(pinnedModelProblems(root), []);
  } finally {
    deleteTempDir(root);
  }
});

test("a role that resolves to a different id fails", () => {
  const root = createTempDir("trio-pinned-diff-");
  try {
    writePinnedRepo(root, { tester: "global.moonshotai.kimi-k3" });
    const problems = pinnedModelProblems(root);
    assert.equal(problems.length > 0, true, problems.join("\n"));
    assert.match(problems.join("\n"), /tester/);
    assert.match(problems.join("\n"), /pinned/);
  } finally {
    deleteTempDir(root);
  }
});

test("an unpinned id fails even when every role uses it", () => {
  const root = createTempDir("trio-pinned-float-");
  try {
    writePinnedRepo(root, { pinned: "latest", engineer: "latest", tester: "latest", chat: "latest", models: ["latest"] });
    const problems = pinnedModelProblems(root);
    assert.equal(problems.length > 0, true, problems.join("\n"));
    assert.match(problems.join("\n"), /unpinned|pinned/);
  } finally {
    deleteTempDir(root);
  }
});

test("a role with more than one ladder rung fails because it does not resolve to one id", () => {
  const root = createTempDir("trio-pinned-ladder-");
  try {
    writePinnedRepo(root, { extraEngineerRung: "global.moonshotai.kimi-k3" });
    const problems = pinnedModelProblems(root);
    assert.equal(problems.length > 0, true, problems.join("\n"));
    assert.match(problems.join("\n"), /engineer/);
  } finally {
    deleteTempDir(root);
  }
});

test("role_models that disagree with the pinned id fail", () => {
  const root = createTempDir("trio-pinned-role-");
  try {
    writePinnedRepo(root, { roleEngineer: "global.moonshotai.kimi-k3" });
    const problems = pinnedModelProblems(root);
    assert.equal(problems.length > 0, true, problems.join("\n"));
    assert.match(problems.join("\n"), /engineer/);
  } finally {
    deleteTempDir(root);
  }
});

test("a models list with two ids fails because the pin is not a single model", () => {
  const root = createTempDir("trio-pinned-list-");
  try {
    writePinnedRepo(root, { models: [PINNED, "global.moonshotai.kimi-k3"] });
    const problems = pinnedModelProblems(root);
    assert.equal(problems.length > 0, true, problems.join("\n"));
    assert.match(problems.join("\n"), /models/);
  } finally {
    deleteTempDir(root);
  }
});

test("a role with no model ladder fails the check", () => {
  const root = createTempDir("trio-pinned-missing-");
  try {
    writePinnedRepo(root);
    writeFileSync(join(root, "config", "base.yaml"), [
      "pinned_model:",
      "  id: " + PINNED,
      "  end_of_life: \"2099-01-01\"",
      "  end_of_life_source: https://example.invalid/model-card",
      "agents:",
      "  chief_of_staff:",
      "    model_ladder:",
      "      - provider: bedrock",
      "        name: " + PINNED,
      "  engineer:",
      "    framework: openhands",
      "",
    ].join("\n"));
    assert.deepEqual(pinnedModelProblems(root), ["Fix: role agents.engineer does not resolve to a pinned model id."]);
  } finally {
    deleteTempDir(root);
  }
});

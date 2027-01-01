import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { repairExternalBinSymlinks } from "../src/generate.ts";
import {
  createOpencodeDriver,
  opencodeConfig,
  opencodeModel,
  resolveBuilderDriver,
  selectBuilderDriver,
} from "../src/opencode-driver.ts";

test("builder driver selection prefers env, then trio.config.yaml, then installed OpenCode", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-driver-"));
  try {
    assert.equal(resolveBuilderDriver({ env: {}, roots: [root], installed: false }), "tool-loop");
    assert.equal(resolveBuilderDriver({ env: {}, roots: [root], installed: true }), "opencode");
    writeFileSync(join(root, "trio.config.yaml"), "version: 1\ndriver: tool-loop\n");
    assert.equal(resolveBuilderDriver({ env: {}, roots: [root], installed: true }), "tool-loop");
    writeFileSync(join(root, "trio.config.yaml"), "version: 1\ndriver: opencode\n");
    assert.equal(resolveBuilderDriver({ env: {}, roots: [root], installed: true }), "opencode");
    assert.equal(resolveBuilderDriver({ env: {}, roots: [root], installed: false }), "opencode");
    assert.equal(resolveBuilderDriver({ env: { TRIO_BUILDER_DRIVER: "opencode" }, roots: [root], installed: false }), "opencode");
    assert.equal(resolveBuilderDriver({ env: { TRIO_BUILDER_DRIVER: "tool-loop" }, roots: [root], installed: true }), "tool-loop");
    assert.equal(resolveBuilderDriver({ env: { TRIO_BUILDER_DRIVER: "opencode" }, roots: [root], installed: true }), "opencode");
    assert.throws(() => resolveBuilderDriver({ env: { TRIO_BUILDER_DRIVER: "other" }, installed: true }), /unknown builder driver other/);
    assert.equal(selectBuilderDriver("opencode").id, "opencode");
    assert.equal(selectBuilderDriver("tool-loop").id, "tool-loop");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("OpenCode model and config target Bedrock profiles or OpenAI-compatible gateways", () => {
  assert.equal(opencodeModel({ TRIO_MODEL: "qwen.example-v1:0" }), "amazon-bedrock/qwen.example-v1:0");
  const bedrock = opencodeConfig({ TRIO_MODEL: "qwen.example-v1:0", AWS_REGION: "ap-southeast-2", AWS_PROFILE: "gday" }) as {
    provider: { "amazon-bedrock": { options: { region: string; profile: string } } };
    permission: { external_directory: string };
  };
  assert.equal(bedrock.provider["amazon-bedrock"].options.region, "ap-southeast-2");
  assert.equal(bedrock.provider["amazon-bedrock"].options.profile, "gday");
  assert.equal(bedrock.permission.external_directory, "deny");
  assert.equal(
    opencodeModel({ TRIO_PROVIDER: "openai-compatible", TRIO_MODEL: "team-model" }),
    "trio-openai/team-model",
  );
});

test("OpenCode driver feeds raw gate failures back and stops after three attempts", async () => {
  const prompts: { prompt: string; continuation: boolean }[] = [];
  const driver = createOpencodeDriver(
    async (input) => {
      prompts.push({ prompt: input.prompt, continuation: input.continuation });
      return { ok: true, output: "", timedOut: false };
    },
    () => "/usr/bin/opencode",
  );
  let gates = 0;
  const failed = await driver.run({
    worktree: tmpdir(),
    system: "Stay inside the worktree.",
    brief: "Build the page.",
    converse: async () => ({ text: "", toolCalls: [], stopReason: "" }),
    evaluateGates: async () => {
      gates += 1;
      return { ok: false, output: `RAW_GATE_FAILURE_${gates}` };
    },
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.attempts, 3);
  assert.equal(prompts.length, 3);
  assert.equal(prompts[0]?.continuation, false);
  assert.equal(prompts[1]?.continuation, true);
  assert.match(prompts[1]?.prompt ?? "", /RAW_GATE_FAILURE_1/);
  assert.match(prompts[2]?.prompt ?? "", /RAW_GATE_FAILURE_2/);

  const passing = createOpencodeDriver(
    async () => ({ ok: true, output: "", timedOut: false }),
    () => "/usr/bin/opencode",
  );
  let calls = 0;
  const passed = await passing.run({
    worktree: tmpdir(),
    system: "system",
    brief: "brief",
    converse: async () => ({ text: "", toolCalls: [], stopReason: "" }),
    evaluateGates: async () => {
      calls += 1;
      return calls === 1 ? { ok: false, output: "RAW_GATE_FAILURE" } : { ok: true, output: "ok" };
    },
  });
  assert.equal(passed.ok, true);
  assert.equal(passed.attempts, 2);
});

test("#265 repairs node_modules/.bin symlinks that point outside the checkout", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-265-"));
  const other = mkdtempSync(join(tmpdir(), "trio-265-src-"));
  try {
    const write = (base: string, rel: string, content: string): void => {
      mkdirSync(dirname(join(base, rel)), { recursive: true });
      writeFileSync(join(base, rel), content);
    };
    write(root, "node_modules/next/dist/bin/next", "#!/usr/bin/env node\n");
    write(other, "node_modules/next/dist/bin/next", "#!/usr/bin/env node\n");
    mkdirSync(join(root, "node_modules/.bin"), { recursive: true });
    symlinkSync(join(other, "node_modules/next/dist/bin/next"), join(root, "node_modules/.bin/next"));
    assert.equal(repairExternalBinSymlinks(root), 1);
    assert.equal(readlinkSync(join(root, "node_modules/.bin/next")), "../next/dist/bin/next");
    assert.equal(repairExternalBinSymlinks(root), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

test("#319 keeps a package symlink that points outside the checkout", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-319-link-"));
  const other = mkdtempSync(join(tmpdir(), "trio-319-link-src-"));
  try {
    mkdirSync(join(other, "node_modules/playwright"), { recursive: true });
    writeFileSync(join(other, "node_modules/playwright/package.json"), "{\"name\":\"playwright\"}\n");
    mkdirSync(join(root, "node_modules"), { recursive: true });
    symlinkSync(join(other, "node_modules/playwright"), join(root, "node_modules/playwright"));
    assert.equal(repairExternalBinSymlinks(root), 0);
    assert.equal(readlinkSync(join(root, "node_modules/playwright")), join(other, "node_modules/playwright"));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

test("#265 repairs nested node_modules symlinks that point outside the checkout", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-265-nested-"));
  const other = mkdtempSync(join(tmpdir(), "trio-265-nested-src-"));
  try {
    mkdirSync(join(root, "node_modules/.pnpm/react@19.2.3/node_modules/react"), { recursive: true });
    writeFileSync(join(root, "node_modules/.pnpm/react@19.2.3/node_modules/react/index.js"), "module.exports = {};\n");
    mkdirSync(join(root, "node_modules/.pnpm/react-dom@19.2.3_react@19.2.3/node_modules"), { recursive: true });
    mkdirSync(join(other, "node_modules/.pnpm/react@19.2.3/node_modules/react"), { recursive: true });
    symlinkSync(
      join(other, "node_modules/.pnpm/react@19.2.3/node_modules/react"),
      join(root, "node_modules/.pnpm/react-dom@19.2.3_react@19.2.3/node_modules/react"),
    );
    assert.equal(repairExternalBinSymlinks(root), 1);
    assert.equal(
      readlinkSync(join(root, "node_modules/.pnpm/react-dom@19.2.3_react@19.2.3/node_modules/react")),
      "../../react@19.2.3/node_modules/react",
    );
    assert.equal(repairExternalBinSymlinks(root), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

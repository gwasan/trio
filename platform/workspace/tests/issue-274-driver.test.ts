import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createOpencodeDriver, resolveBuilderDriver } from "../src/opencode-driver.ts";
import { executeTool, toolLoopDriver } from "../src/tool-loop-driver.ts";

test("#274 an explicit opencode driver does not silently fall back to tool-loop", async () => {
  assert.equal(resolveBuilderDriver({ env: { TRIO_BUILDER_DRIVER: "opencode" }, installed: false }), "opencode");
  const driver = createOpencodeDriver(
    async () => {
      throw new Error("OpenCode runner should not start when the binary is missing.");
    },
    () => undefined,
  );
  const result = await driver.run({
    worktree: tmpdir(),
    system: "system",
    brief: "brief",
    converse: async () => {
      throw new Error("tool-loop converse should not run when opencode is selected.");
    },
    evaluateGates: async () => ({ ok: true, output: "ok" }),
  });
  assert.equal(result.ok, false);
  assert.match(result.lastFailure, /opencode command is not installed/);
  assert.equal(result.notes.includes("Builder driver: opencode"), true);
});

test("#274 tool-loop notes record the builder driver", async () => {
  const root = mkdtempSync(join(tmpdir(), "trio-274-driver-"));
  try {
    const result = await toolLoopDriver.run({
      worktree: root,
      system: "system",
      brief: "brief",
      converse: async () => ({ text: "done", toolCalls: [], stopReason: "end_turn" }),
      evaluateGates: async () => ({ ok: true, output: "ok" }),
    });
    assert.equal(result.ok, true);
    assert.equal(result.notes[0], "Builder driver: tool-loop");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#274 malformed tool names return a clean tool error", async () => {
  const root = mkdtempSync(join(tmpdir(), "trio-274-tool-"));
  try {
    for (const name of ["read file", "read.file", "read:file", "", "read/file", "read file!"]) {
      const result = await executeTool(root, { id: "call-1", name, input: {} });
      assert.equal(result.isError, true, name);
      assert.match(result.content, /invalid tool name/);
    }
    const unknown = await executeTool(root, { id: "call-2", name: "not_a_tool", input: {} });
    assert.equal(unknown.isError, true);
    assert.match(unknown.content, /unknown tool not_a_tool/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

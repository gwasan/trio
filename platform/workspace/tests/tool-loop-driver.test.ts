import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { ConversationMessage, ToolConversationRequest } from "../../model-provider/src/index.ts";
import { supportsToolCalling } from "../src/builder-driver.ts";
import { executeTool, resolveWorktreePath, runSandboxedCommand, toolLoopDriver, TOOL_DEFINITIONS } from "../src/tool-loop-driver.ts";

function tempRoot(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("the tool loop exposes exactly six tools", () => {
  assert.deepEqual(
    TOOL_DEFINITIONS.map((tool) => tool.name),
    ["list_files", "read_file", "search_files", "write_file", "edit_file", "run_command"],
  );
});

test("the worktree sandbox rejects traversal, outside absolute paths, and symlink escapes", async () => {
  const root = tempRoot("trio-sandbox-");
  const outside = tempRoot("trio-outside-");
  try {
    writeFileSync(join(root, "inside.txt"), "inside\n");
    writeFileSync(join(outside, "secret.txt"), "outside\n");
    symlinkSync(join(outside, "secret.txt"), join(root, "escape.txt"));
    symlinkSync(outside, join(root, "escape-dir"));
    assert.throws(() => resolveWorktreePath(root, "../secret.txt"), /parent directory/);
    assert.throws(() => resolveWorktreePath(root, join(outside, "secret.txt")), /outside the repository worktree/);
    assert.throws(() => resolveWorktreePath(root, "escape.txt"), /symbolic link/);
    const escapedWrite = await executeTool(root, {
      id: "w1",
      name: "write_file",
      input: { path: "escape-dir/new.txt", content: "nope" },
    });
    assert.equal(escapedWrite.isError, true);
    const traversal = await executeTool(root, { id: "r1", name: "read_file", input: { path: "../secret.txt" } });
    assert.equal(traversal.isError, true);
    const read = await executeTool(root, { id: "r2", name: "read_file", input: { path: "inside.txt" } });
    assert.match(read.content, /inside/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("run_command times out and truncates large output", async () => {
  const root = tempRoot("trio-command-");
  try {
    const started = Date.now();
    const timed = await runSandboxedCommand(root, "sleep 5", 400);
    assert.equal(timed.ok, false);
    assert.match(timed.output, /killed after/);
    assert.equal(Date.now() - started < 4000, true);
    const big = await runSandboxedCommand(root, "node -e \"process.stdout.write('x'.repeat(5000))\"", 10_000, 200);
    assert.match(big.output, /output truncated at 200 characters/);
    assert.equal(big.output.length < 400, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("file tools list, search, write, and edit uniquely inside the worktree", async () => {
  const root = tempRoot("trio-tools-");
  try {
    mkdirSync(join(root, "node_modules"));
    writeFileSync(join(root, "node_modules", "skip.js"), "hidden\n");
    const wrote = await executeTool(root, {
      id: "1",
      name: "write_file",
      input: { path: "src/app.txt", content: "alpha\nbeta\nalpha\n" },
    });
    assert.equal(wrote.isError, undefined);
    const listed = await executeTool(root, { id: "2", name: "list_files", input: {} });
    assert.match(listed.content, /src\/app\.txt/);
    assert.equal(listed.content.includes("skip.js"), false);
    const ranged = await executeTool(root, {
      id: "3",
      name: "read_file",
      input: { path: "src/app.txt", start_line: 2, end_line: 2 },
    });
    assert.equal(ranged.content, "2: beta");
    const found = await executeTool(root, { id: "4", name: "search_files", input: { query: "beta" } });
    assert.match(found.content, /src\/app\.txt:2: beta/);
    const duplicate = await executeTool(root, {
      id: "5",
      name: "edit_file",
      input: { path: "src/app.txt", old_text: "alpha", new_text: "gamma" },
    });
    assert.equal(duplicate.isError, true);
    const edited = await executeTool(root, {
      id: "6",
      name: "edit_file",
      input: { path: "src/app.txt", old_text: "beta", new_text: "delta" },
    });
    assert.equal(edited.isError, undefined);
    assert.equal(readFileSync(join(root, "src/app.txt"), "utf8"), "alpha\ndelta\nalpha\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the tool loop executes tools across turns and feeds raw gate failures back", async () => {
  const root = tempRoot("trio-loop-");
  try {
    const requests: ToolConversationRequest[] = [];
    let calls = 0;
    const converse = async (request: ToolConversationRequest) => {
      requests.push(request);
      calls += 1;
      if (calls === 1) {
        return {
          text: "",
          toolCalls: [{ id: "c1", name: "write_file", input: { path: "notes.txt", content: "first\n" } }],
          stopReason: "tool_use",
        };
      }
      return { text: "done", toolCalls: [], stopReason: "end_turn" };
    };
    let gates = 0;
    const result = await toolLoopDriver.run({
      worktree: root,
      system: "Stay inside the worktree.",
      brief: "Write notes.",
      converse,
      evaluateGates: async () => {
        gates += 1;
        if (gates === 1) return { ok: false, output: "RAW_GATE_FAILURE: tests/notes.test.js failed\nAssertionError: expected notes" };
        return { ok: true, output: "passed" };
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.attempts, 2);
    assert.equal(readFileSync(join(root, "notes.txt"), "utf8"), "first\n");
    const feedback = requests.flatMap((request) => [...request.messages]).filter((message: ConversationMessage) => message.role === "user");
    assert.equal(
      feedback.some((message) => message.role === "user" && (message.text ?? "").includes("RAW_GATE_FAILURE: tests/notes.test.js failed")),
      true,
    );
    assert.equal(requests[0]?.tools?.length, 6);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("providers without native tool calling stay on the single-turn path", () => {
  assert.equal(
    supportsToolCalling({
      id: "bedrock",
      modelId: "example",
      complete: async () => "text",
    }),
    false,
  );
  assert.equal(
    supportsToolCalling({
      id: "bedrock",
      modelId: "example",
      complete: async () => "text",
      converseTools: async () => ({ text: "", toolCalls: [], stopReason: "" }),
    }),
    true,
  );
});

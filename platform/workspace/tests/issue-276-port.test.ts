import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { opencodeChildEnv, runOpencode } from "../src/opencode-driver.ts";
import { runSandboxedCommand } from "../src/tool-loop-driver.ts";

function fakeOpencode(root: string): string {
  const bin = join(root, "fake-opencode.mjs");
  writeFileSync(
    bin,
    [
      "#!/usr/bin/env node",
      'import { writeFileSync } from "node:fs";',
      'writeFileSync(process.env.RECORD_PATH, JSON.stringify({ port: process.env.PORT ?? null, keys: Object.keys(process.env) }));',
      'process.stdout.write("fake opencode finished\\n");',
      "",
    ].join("\n"),
  );
  chmodSync(bin, 0o755);
  return bin;
}

test("#276 the spawned OpenCode child never inherits the portal PORT", async () => {
  const root = mkdtempSync(join(tmpdir(), "trio-276-port-"));
  try {
    const recordPath = join(root, "record.json");
    const parent: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "",
      PORT: "8080",
      RECORD_PATH: recordPath,
      TRIO_PROVIDER: "openai-compatible",
    };
    const result = await runOpencode({
      binary: fakeOpencode(root),
      worktree: root,
      prompt: "build",
      continuation: false,
      timeoutMs: 20_000,
      env: parent,
    });
    assert.equal(result.ok, true, result.output);
    const recorded = JSON.parse(readFileSync(recordPath, "utf8")) as { port: string | null; keys: string[] };
    assert.equal(recorded.port, null);
    assert.equal(recorded.keys.includes("PORT"), false);
    assert.equal(parent.PORT, "8080");
    const child = await opencodeChildEnv({ PORT: "8080", HOME: "/home/node" });
    assert.equal("PORT" in child, false);
    assert.equal(child.HOME, "/home/node");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#276 tool-loop builder commands never inherit the portal PORT", async () => {
  const root = mkdtempSync(join(tmpdir(), "trio-276-tool-loop-"));
  const previous = process.env.PORT;
  process.env.PORT = "8080";
  try {
    const result = await runSandboxedCommand(
      root,
      "node -e \"process.stdout.write(Object.prototype.hasOwnProperty.call(process.env, 'PORT') ? 'PORT=' + process.env.PORT : 'PORT_ABSENT')\"",
    );
    assert.equal(result.ok, true, result.output);
    assert.match(result.output, /PORT_ABSENT/);
    assert.equal(process.env.PORT, "8080");
  } finally {
    if (previous === undefined) delete process.env.PORT;
    else process.env.PORT = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

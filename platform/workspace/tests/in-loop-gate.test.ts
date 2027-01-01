import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";

import { inLoopGatePlugin } from "../src/in-loop-gate-plugin.ts";

test("the in-loop gate runs once per idle and not after each tool call", async () => {
  const root = mkdtempSync(join(tmpdir(), "trio-idle-gate-"));
  try {
    mkdirSync(join(root, "scripts"), { recursive: true });
    writeFileSync(join(root, "scripts", "trio-product-gate.mjs"), [
      "import { appendFileSync } from 'node:fs';",
      "appendFileSync(new URL('./runs.txt', import.meta.url), 'run\\n');",
      "console.log('trio-product-gate: summary');",
      "console.log('fail tests');",
      "process.exit(1);",
      "",
    ].join("\n"));
    spawnSync("git", ["init", "-q"], { cwd: root });
    const pluginPath = join(root, "plugin.mjs");
    writeFileSync(pluginPath, inLoopGatePlugin());
    const loaded = await import(pathToFileURL(pluginPath).href) as { TrioInLoopGate: (input: { directory: string }) => Promise<{ event?: (input: { event: unknown }) => Promise<void>; "tool.execute.after"?: unknown }> };
    const hooks = await loaded.TrioInLoopGate({ directory: root });
    assert.equal(hooks["tool.execute.after"], undefined);
    assert.equal(typeof hooks.event, "function");
    await hooks.event?.({ event: { type: "session.status", properties: { status: { type: "busy" } } } });
    const runs = () => {
      try { return readFileSync(join(root, "scripts", "runs.txt"), "utf8").trim().split("\n").filter(Boolean).length; } catch { return 0; }
    };
    assert.equal(runs(), 0);
    await hooks.event?.({ event: { type: "session.idle" } });
    await hooks.event?.({ event: { type: "session.status", properties: { status: { type: "idle" } } } });
    assert.equal(runs(), 1);
    await hooks.event?.({ event: { type: "session.status", properties: { status: { type: "busy" } } } });
    await hooks.event?.({ event: { type: "session.idle" } });
    assert.equal(runs(), 2);
    const log = readFileSync(join(root, ".git", "trio-in-loop-gate.jsonl"), "utf8");
    assert.equal(log.includes("trio-product-gate: summary"), true, log);
    assert.equal(log.includes("appendFileSync"), false, log);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("OpenCode is launched with only Trio's pinned config and plugin", () => {
  const source = readFileSync(new URL("../src/opencode-driver.ts", import.meta.url), "utf8");
  assert.equal(source.includes('"--pure"'), false);
  assert.equal(source.includes("OPENCODE_CONFIG: configPath"), true);
  assert.equal(source.includes("OPENCODE_CONFIG_DIR: configDir"), true);
  assert.equal(source.includes("XDG_CONFIG_HOME: join(configDir, \"xdg\")"), true);
  assert.equal(source.includes('OPENCODE_DISABLE_PROJECT_CONFIG: "1"'), true);
  assert.equal(source.includes("config.plugin = [pluginPath]"), true);
  assert.equal(source.includes("writeFileSync(pluginPath, inLoopGatePlugin())"), true);
  assert.equal(source.includes("seedOpencodePlugin(configDir)"), true);
  assert.equal(source.includes('join(configDir, "xdg", "opencode")'), true);
});

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { productGateScript } from "../src/product-gate.ts";
import { runOpencode, terminateWorktreeProcesses } from "../src/opencode-driver.ts";

function checkWording(page: string): { status: number | null; output: string } {
  const root = mkdtempSync(join(tmpdir(), "trio-placeholder-attr-"));
  try {
    mkdirSync(join(root, "app"), { recursive: true });
    writeFileSync(join(root, "app/page.tsx"), page);
    const script = productGateScript("nextjs");
    const from = script.indexOf("const placeholder =");
    const to = script.indexOf("const layout =", from);
    assert.ok(from > 0 && to > from);
    const harness = [
      'import { readFileSync } from "node:fs";',
      'import { join, relative } from "node:path";',
      "const root = process.argv[2];",
      'const files = [join(root, "app/page.tsx")];',
      "function fail(message) { console.error(message); process.exit(1); }",
      script.slice(from, to),
    ].join("\n");
    const harnessPath = join(root, "check.mjs");
    writeFileSync(harnessPath, harness);
    const ran = spawnSync(process.execPath, [harnessPath, root], { encoding: "utf8", timeout: 30_000 });
    return { status: ran.status, output: String(ran.stdout ?? "") + String(ran.stderr ?? "") };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("the placeholder attribute name passes while placeholder wording and TODO still fail with the matched word", () => {
  const clean = checkWording('<input name="query" placeholder="Search contacts" />\n');
  assert.equal(clean.status, 0, clean.output);
  const valued = checkWording('<input name="query" placeholder="placeholder text" />\n');
  assert.equal(valued.status, 1);
  assert.match(valued.output, /Fix: app\/page\.tsx contains placeholder or internal wording \("placeholder"\)\./);
  const todo = checkWording("<p>TODO</p>\n");
  assert.equal(todo.status, 1);
  assert.match(todo.output, /Fix: app\/page\.tsx contains placeholder or internal wording \("TODO"\)\./);
  const visible = checkWording("<p>This is a placeholder</p>\n");
  assert.equal(visible.status, 1);
  for (const word of ["FIXME", "lorem ipsum", "changeme", "your-app-here"]) {
    const failed = checkWording(`<p>${word}</p>\n`);
    assert.equal(failed.status, 1, word);
    assert.ok(failed.output.includes(`("${word}")`), failed.output);
  }
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("OpenCode resolves on exit when a detached child keeps stdio open and leftover worktree processes are terminated", async () => {
  const root = mkdtempSync(join(tmpdir(), "trio-opencode-exit-"));
  const outside = mkdtempSync(join(tmpdir(), "trio-opencode-outside-"));
  const bin = join(root, "fake-opencode.mjs");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: process.cwd(), detached: true, stdio: ["ignore", "inherit", "inherit"] });
process.stdout.write("holder " + holder.pid + "\\n");
holder.unref();
process.exit(0);
`,
  );
  chmodSync(bin, 0o755);
  const stranger = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: outside, detached: true, stdio: "ignore" });
  stranger.unref();
  try {
    const started = Date.now();
    const result = await runOpencode({
      binary: bin,
      worktree: root,
      prompt: "build",
      continuation: false,
      timeoutMs: 20_000,
    });
    const elapsed = Date.now() - started;
    assert.equal(result.timedOut, false);
    assert.equal(result.ok, true);
    assert.ok(elapsed < 10_000, `resolved in ${elapsed}ms`);
    const holder = Number(/holder (\d+)/.exec(result.output)?.[1]);
    assert.ok(Number.isInteger(holder) && holder > 0, result.output);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(alive(holder), false);
    assert.equal(alive(stranger.pid ?? 0), true);
    assert.equal(alive(process.pid), true);
  } finally {
    try {
      if (stranger.pid !== undefined) process.kill(stranger.pid, "SIGKILL");
    } catch {}
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("worktree cleanup leaves the current process and its parent alone", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-opencode-self-"));
  const previous = process.cwd();
  let killed: number[] = [];
  try {
    process.chdir(root);
    killed = terminateWorktreeProcesses(root);
  } finally {
    process.chdir(previous);
    rmSync(root, { recursive: true, force: true });
  }
  assert.equal(killed.includes(process.pid), false);
  assert.equal(killed.includes(process.ppid), false);
  assert.equal(alive(process.pid), true);
});

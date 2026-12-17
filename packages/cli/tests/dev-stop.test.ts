import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { createTempDir, deleteTempDir } from "../../../platform/gate/src/temp-dir.ts";
import { devScriptParent, signalDevCommand } from "../src/dev-ports.ts";

test("stopping a dev script signals the server and pnpm exits 0", { timeout: 30_000 }, async () => {
  const dir = createTempDir("trio-dev-stop-");
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({ name: "dev-stop", private: true, scripts: { dev: "node server.mjs" } })}\n`,
  );
  writeFileSync(
    join(dir, "server.mjs"),
    "process.on('SIGTERM', () => process.exit(0));\nconsole.log('ready');\nsetInterval(() => {}, 1000);\n",
  );
  const output: Buffer[] = [];
  const child = spawn("pnpm", ["run", "dev"], {
    cwd: dir,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (chunk: Buffer) => output.push(chunk));
  child.stderr?.on("data", (chunk: Buffer) => output.push(chunk));
  try {
    const started = Date.now();
    while (Date.now() - started < 10_000 && child.exitCode === null) {
      const text = Buffer.concat(output).toString();
      if (text.includes("ready")) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    signalDevCommand(child);
    const status = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("pnpm did not exit")), 5_000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code ?? 1);
      });
    });
    const text = Buffer.concat(output).toString();
    assert.equal(status, 0, text);
    assert.equal(text.includes("ELIFECYCLE"), false, text);
  } finally {
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // The dev process already exited.
      }
    }
    deleteTempDir(dir);
  }
});

test("a team dev parent exits 0 when its server is terminated", { timeout: 20_000 }, async () => {
  const dir = createTempDir("trio-dev-parent-");
  writeFileSync(join(dir, "server.mjs"), "console.log('ready');\nsetInterval(() => {}, 1000);\n");
  const output: Buffer[] = [];
  const child = spawn(process.execPath, ["-e", devScriptParent], {
    cwd: dir,
    env: { ...process.env, TRIO_DEV_SCRIPT: "node server.mjs" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (chunk: Buffer) => output.push(chunk));
  child.stderr?.on("data", (chunk: Buffer) => output.push(chunk));
  try {
    const started = Date.now();
    while (Date.now() - started < 5_000 && child.exitCode === null) {
      if (Buffer.concat(output).toString().includes("ready")) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    signalDevCommand(child);
    const status = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("dev parent did not exit")), 5_000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code ?? 1);
      });
    });
    const text = Buffer.concat(output).toString();
    assert.equal(status, 0, text);
    assert.equal(text.includes("ELIFECYCLE"), false, text);
  } finally {
    if (child.exitCode === null && child.pid !== undefined) {
      try {
        process.kill(child.pid, "SIGKILL");
      } catch {
        // The parent already exited.
      }
    }
    deleteTempDir(dir);
  }
});

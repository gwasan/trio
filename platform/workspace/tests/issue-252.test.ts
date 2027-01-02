import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { generateProduct, repairHints, runTests, TEST_RUN_TIMEOUT_MS } from "../src/generate.ts";
import "./fixture-browser-checkers.ts";

function writeFile(root: string, relativePath: string, content: string): void {
  const path = join(root, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function git(root: string, args: string[]): void {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

function seedCheckout(prefix: string, testScript: string, nextjs: boolean): string {
  const checkout = mkdtempSync(join(tmpdir(), prefix));
  writeFile(
    checkout,
    "package.json",
    JSON.stringify({
      name: "web",
      private: true,
      ...(nextjs ? { dependencies: { next: "15.5.9" } } : {}),
      scripts: { test: testScript },
    }) + "\n",
  );
  if (nextjs) {
    writeFile(checkout, ".gitignore", "node_modules/\n.next/\n");
    writeFile(checkout, "app/page.tsx", "export default function Page() { return null; }\n");
    writeFile(checkout, "node_modules/next/package.json", JSON.stringify({ name: "next", version: "15.5.9" }) + "\n");
    git(checkout, ["init", "-q", "-b", "main"]);
    git(checkout, ["config", "user.name", "Trio"]);
    git(checkout, ["config", "user.email", "trio@localhost"]);
    git(checkout, ["add", "-A"]);
    git(checkout, ["commit", "-q", "-m", "seed"]);
  }
  return checkout;
}

function alive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return !/\) Z /.test(stat);
  } catch {
    return false;
  }
}

async function waitUntilDead(pid: number): Promise<boolean> {
  for (let i = 0; i < 30 && alive(pid); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return !alive(pid);
}

async function waitForPidFile(path: string): Promise<number> {
  for (let i = 0; i < 50; i += 1) {
    if (existsSync(path)) {
      const pid = Number(readFileSync(path, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0) return pid;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return 0;
}

const leakAndHang = `const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
writeFileSync("leak.pid", String(child.pid));
console.log("ok 1 - alerts API and page");
setInterval(() => {}, 1000);
`;

const leakAndExit = `const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
writeFileSync("leak.pid", String(child.pid));
console.log("ok 1 - alerts API and page");
setTimeout(() => process.exit(0), 300);
`;

test("issue 252: the default test timeout is at least 120 seconds", () => {
  assert.ok(TEST_RUN_TIMEOUT_MS >= 120_000, String(TEST_RUN_TIMEOUT_MS));
});

test("issue 252: a hung test command fails with a TEST_TIMEOUT diagnostic and leaves no leaked child", async () => {
  const checkout = seedCheckout("trio-252-hang-", "node hang.cjs", false);
  try {
    writeFile(checkout, "hang.cjs", leakAndHang);
    const result = runTests(checkout, "npm test", 3_000);
    assert.equal(result.ok, false, result.out);
    assert.match(result.out, /ok 1 - alerts API and page/);
    assert.match(result.out, /TEST_TIMEOUT: the test command was killed after 3 seconds/);
    assert.match(result.out, /leaked child server process/);
    const pid = await waitForPidFile(join(checkout, "leak.pid"));
    assert.ok(pid > 0, "leaked child pid recorded");
    assert.equal(await waitUntilDead(pid), true, `leaked child ${pid} still alive`);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("issue 252: a test command that exits 0 while a leaked child holds stdout is a TEST_TIMEOUT failure", async () => {
  const checkout = seedCheckout("trio-252-exit-", "node leak.cjs", false);
  try {
    writeFile(checkout, "leak.cjs", leakAndExit);
    const result = runTests(checkout, "npm test", 3_000);
    assert.equal(result.ok, false, result.out);
    assert.match(result.out, /TEST_TIMEOUT/);
    const pid = await waitForPidFile(join(checkout, "leak.pid"));
    assert.ok(pid > 0, "leaked child pid recorded");
    assert.equal(await waitUntilDead(pid), true, `leaked child ${pid} still alive`);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("issue 252: a passing test command still passes and a failing one still fails", () => {
  const checkout = seedCheckout("trio-252-pass-", "node -e \"console.log('pass 1')\"", false);
  try {
    const passed = runTests(checkout, "npm test");
    assert.equal(passed.ok, true, passed.out);
    assert.doesNotMatch(passed.out, /TEST_TIMEOUT/);
    writeFile(checkout, "package.json", JSON.stringify({ name: "web", private: true, scripts: { test: "node -e \"process.exit(1)\"" } }) + "\n");
    const failed = runTests(checkout, "npm test");
    assert.equal(failed.ok, false, failed.out);
    assert.doesNotMatch(failed.out, /TEST_TIMEOUT/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("issue 252: Next.js builder prompt starts Next.js directly in a detached process group", async () => {
  const checkout = seedCheckout("trio-252-prompt-", "node --test", true);
  try {
    const prompts: string[] = [];
    const provider: ModelProvider = {
      id: "openai-compatible",
      modelId: "stub-engineer",
      async complete(request) {
        prompts.push(request.message);
        return "not a manifest";
      },
    };
    await generateProduct({
      checkout,
      team: "team-c",
      title: "Create app/alerts/page.tsx, app/api/alerts/route.ts and tests/alerts.test.js.",
      plan: "Write tests/alerts.test.js against a started Next.js server.",
      provider,
    });
    const prompt = prompts[0] ?? "";
    assert.match(prompt, /process\.execPath/);
    assert.match(prompt, /node_modules\/next\/dist\/bin\/next/);
    assert.match(prompt, /NEVER with `npx next start`/);
    assert.match(prompt, /detached: true, stdio: "ignore"/);
    assert.match(prompt, /process\.kill\(-server\.pid, "SIGKILL"\)/);
    assert.doesNotMatch(prompt, /`npx next start -p <port>`/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("issue 252: TEST_TIMEOUT adds the direct next binary and process-group kill repair hint", () => {
  const hints = repairHints("ok 1 - alerts API and page\nTEST_TIMEOUT: the test command was killed after 120 seconds without exiting.").join("\n");
  assert.match(hints, /Hint: TEST_TIMEOUT/);
  assert.match(hints, /process\.execPath/);
  assert.match(hints, /node_modules\/next\/dist\/bin\/next/);
  assert.match(hints, /never `npx next start`/);
  assert.match(hints, /detached: true, stdio: "ignore"/);
  assert.match(hints, /process\.kill\(-server\.pid, "SIGKILL"\)/);
  const startTimeout = repairHints("error: 'Server start timeout'").join("\n");
  assert.match(startTimeout, /node_modules\/next\/dist\/bin\/next/);
  assert.doesNotMatch(startTimeout, /`npx next start -p <port>`/);
});

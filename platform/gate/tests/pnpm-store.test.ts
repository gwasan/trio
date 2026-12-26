import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { duplicateSpecProblems } from "../src/check-evidence.ts";
import { imageProblems } from "../src/check-images.ts";
import { withSharedPnpmStore } from "../src/pnpm-store.ts";
import { repoRoot } from "../src/repo-root.ts";
import { gateTestFiles, unrunTestProblems } from "../src/run-tests.ts";
import { teamSpecPaths } from "../src/spec-front.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";

const root = repoRoot(import.meta.url);
const storeModule = pathToFileURL(join(root, "platform/gate/src/pnpm-store.ts")).href;
const runModule = pathToFileURL(join(root, "platform/gate/src/run-tests.ts")).href;

function shimDirFromEnv(env: NodeJS.ProcessEnv): string {
  const first = (env.PATH ?? "").split(delimiter).find((part) => part !== "");
  assert.equal(first !== undefined && first !== "", true, env.PATH);
  return first ?? "";
}

function runChild(source: string, env: NodeJS.ProcessEnv): Promise<{ status: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", source], {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      output += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      output += chunk;
    });
    child.on("close", (status) => {
      resolve({ status, output });
    });
  });
}

test("wrapping the shared pnpm store twice still runs the real pnpm", () => {
  const once = withSharedPnpmStore(process.env);
  const twice = withSharedPnpmStore(once);
  const shimDir = shimDirFromEnv(twice);
  const shim = readFileSync(join(shimDir, "pnpm"), "utf8");
  const real = readFileSync(join(shimDir, "pnpm.real"), "utf8").trim();
  assert.equal(real.includes("trio-pnpm-store-shim"), false, real);
  assert.equal(shim.includes(real), true, shim);
  assert.equal(twice.CI, "true");
  const version = spawnSync("pnpm", ["--version"], { encoding: "utf8", env: twice, timeout: 30_000 });
  assert.equal(version.status, 0, `${version.stdout}\n${version.stderr}`);
  assert.match(version.stdout, /^\d+\.\d+\.\d+/);
  const dir = createTempDir("trio-store-pack-");
  try {
    const packed = spawnSync("pnpm", ["pack", "--pack-destination", dir], {
      cwd: process.cwd(),
      encoding: "utf8",
      env: twice,
      timeout: 180_000,
    });
    assert.equal(packed.status, 0, `${packed.stdout}\n${packed.stderr}`);
    const execed = spawnSync("pnpm", ["exec", "node", "-e", "process.stdout.write('ok')"], {
      encoding: "utf8",
      env: twice,
      timeout: 30_000,
    });
    assert.equal(execed.status, 0, `${execed.stdout}\n${execed.stderr}`);
    assert.equal(execed.stdout, "ok");
  } finally {
    deleteTempDir(dir);
  }
});

test("concurrent processes write separate pnpm store shims", async () => {
  const source = `
    import { withSharedPnpmStore } from ${JSON.stringify(storeModule)};
    const env = withSharedPnpmStore(process.env);
    process.stdout.write((env.PATH ?? "").split(${JSON.stringify(delimiter)})[0] ?? "");
  `;
  const [left, right] = await Promise.all([runChild(source, process.env), runChild(source, process.env)]);
  assert.equal(left.status, 0, left.output);
  assert.equal(right.status, 0, right.output);
  assert.notEqual(left.output, "");
  assert.notEqual(left.output, right.output, `${left.output} ${right.output}`);
});

test("rewriting the pnpm store shim does not break a concurrent pnpm run", async () => {
  const parent = withSharedPnpmStore({ ...process.env, CI: "true" });
  const rewriter = `
    import { withSharedPnpmStore } from ${JSON.stringify(storeModule)};
    import { gateTestEnvironment } from ${JSON.stringify(runModule)};
    const end = Date.now() + 4000;
    while (Date.now() < end) {
      withSharedPnpmStore(process.env);
      gateTestEnvironment();
    }
  `;
  const runner = `
    import { gateTestEnvironment } from ${JSON.stringify(runModule)};
    import { spawnSync } from "node:child_process";
    const end = Date.now() + 4000;
    while (Date.now() < end) {
      const env = gateTestEnvironment();
      const version = spawnSync("pnpm", ["--version"], { encoding: "utf8", env, timeout: 10000 });
      if (version.status !== 0) {
        console.error(version.stderr || version.stdout || version.error);
        process.exit(1);
      }
    }
  `;
  const results = await Promise.all([
    runChild(rewriter, parent),
    runChild(rewriter, parent),
    runChild(runner, parent),
    runChild(runner, parent),
  ]);
  for (const result of results) {
    assert.equal(result.status, 0, result.output);
  }
});

test("repo walkers skip an in-tree shared pnpm store", () => {
  const dir = createTempDir("trio-store-walk-");
  try {
    mkdirSync(join(dir, "specs/payments"), { recursive: true });
    writeFileSync(join(dir, "specs/payments/payments-20261216-01.md"), "identifier: payments-20261216-01\n");
    writeFileSync(join(dir, "playwright.config.ts"), "export default { retries: 0 };\n");
    mkdirSync(join(dir, ".pnpm-shared-store/v10/projects/live-app/apps/support/api/tests"), { recursive: true });
    mkdirSync(join(dir, ".pnpm-shared-store/v10/projects/live-app/specs/payments"), { recursive: true });
    writeFileSync(
      join(dir, ".pnpm-shared-store/v10/projects/live-app/apps/support/api/tests/entry.test.ts"),
      "import { test } from 'node:test';\ntest('ok', () => {});\n",
    );
    writeFileSync(
      join(dir, ".pnpm-shared-store/v10/projects/live-app/specs/payments/payments-20261216-01.md"),
      "identifier: payments-20261216-01\n",
    );
    symlinkSync("/tmp/trio-missing-pnpm-store-target", join(dir, ".pnpm-shared-store/v10/projects/dangling-app"));
    assert.deepEqual(duplicateSpecProblems(dir), []);
    assert.deepEqual(imageProblems(dir), []);
    assert.deepEqual(unrunTestProblems(dir), []);
    assert.deepEqual(teamSpecPaths(dir), ["specs/payments/payments-20261216-01.md"]);
    assert.equal(
      gateTestFiles(dir).some((file) => file.includes(".pnpm-shared-store")),
      false,
    );
  } finally {
    deleteTempDir(dir);
  }
});

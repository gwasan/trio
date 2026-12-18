import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import fc from "fast-check";

import {
  bootCheckout,
  checkoutReadableHolds,
  dockerfileProblems,
  oldUserDataSections,
  secretsStayPrivate,
  worldCanRead,
} from "./checkout-modes.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const SEED = 20261216;
const RUNS = 100;
const work = mkdtempSync(join(tmpdir(), "trio-umask-"));
after(() => rmSync(work, { recursive: true, force: true }));

const demoFiles = [
  { path: "deploy/agent.mjs" },
  { path: "deploy/bedrock.mjs" },
  { path: "deploy/agent.Dockerfile" },
  { path: "apps/payments/web/package.json" },
  { path: "apps/payments/api/src/main.ts" },
  { path: "bin/pnpm", executable: true },
  { path: "deploy/aws/agent.mjs" },
];

test("a checkout under umask 077 leaves every file under /opt/trio readable, and secrets stay 0600", () => {
  for (const renderUmask of [0o022, 0o077]) {
    const result = bootCheckout({ workDir: work, files: demoFiles, renderUmask });
    assert.equal(worldCanRead(result), true, JSON.stringify(result));
    assert.equal(secretsStayPrivate(result), true, JSON.stringify(result.secrets));
    const agent = result.entries.find((entry) => entry.path === "deploy/agent.mjs");
    assert.equal(agent?.mode, 0o644);
    const bin = result.entries.find((entry) => entry.path === "bin/pnpm");
    assert.equal(bin?.mode, 0o755);
  }
});

test("the user-data before issue 132 left the checkout readable only by root", () => {
  const result = bootCheckout({ workDir: work, files: demoFiles, sections: oldUserDataSections() });
  assert.equal(worldCanRead(result), false);
  assert.equal(result.entries.find((entry) => entry.path === "deploy/agent.mjs")?.mode, 0o600);
  assert.equal(secretsStayPrivate(result), true);
});

test("every Dockerfile that switches to a non-root USER copies files with --chmod that USER can read", () => {
  assert.deepEqual(dockerfileProblems(), []);
  for (const file of [
    "template/app/deploy/agent.Dockerfile",
    "deploy/aws/agent.Dockerfile",
    "deploy/aws/memory.Dockerfile",
    "deploy/runtime/Dockerfile",
  ]) {
    const text = readFileSync(join(here, "..", "..", file), "utf8");
    assert.match(text, /^COPY --chmod=644 /m, file);
    assert.match(text, /^USER node$/m, file);
  }
});

test("property: any checkout under umask 077 ends world-readable while secrets stay 0600", () => {
  const name = fc
    .string({ minLength: 1, maxLength: 6, unit: fc.constantFrom(..."abcdefgh") })
    .filter((text) => text !== "git");
  const files = fc
    .uniqueArray(
      fc.record({
        dir: fc.constantFrom("", "deploy", "apps/a/web", "bin", "deploy/aws"),
        name,
        executable: fc.boolean(),
      }),
      { minLength: 1, maxLength: 5, selector: (file) => file.dir + "/" + file.name },
    )
    .map((list) =>
      list.map((file) => ({ path: (file.dir === "" ? "" : file.dir + "/") + file.name, executable: file.executable })),
    )
    .map((list) => [...list, { path: "deploy/aws/keep.txt" }]);
  fc.assert(
    fc.property(files, fc.constantFrom(0o022, 0o077), (list, renderUmask) => {
      assert.equal(checkoutReadableHolds({ workDir: work, files: list, renderUmask }), true, JSON.stringify(list));
    }),
    { seed: SEED, numRuns: RUNS },
  );
});

test("smoke waits up to 1200 seconds and 120 attempts by default, and env vars still override both", () => {
  const script = readFileSync(join(here, "trio-deploy.sh"), "utf8");
  assert.match(script, /attempts="\$\{TRIO_SMOKE_ATTEMPTS:-120\}"/);
  assert.match(script, /limit="\$\{TRIO_SMOKE_TIMEOUT:-1200\}"/);
  assert.match(script, /interval="\$\{TRIO_SMOKE_INTERVAL:-10\}"/);
  const readme = readFileSync(join(here, "README.md"), "utf8");
  assert.match(readme, /up to 1200 seconds/);
  assert.equal(readme.includes("540 seconds"), false);
  const started = Date.now();
  const run = spawnSync("bash", [join(here, "trio-deploy.sh"), "smoke", "--base-url", "https://127.0.0.1:9"], {
    encoding: "utf8",
    env: { ...process.env, TRIO_SMOKE_ATTEMPTS: "1", TRIO_SMOKE_TIMEOUT: "5", TRIO_SMOKE_REQUEST_TIMEOUT: "2" },
    timeout: 60_000,
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stdout + run.stderr, /attempt 1 of 1/);
  assert.ok(Date.now() - started < 30_000);
});

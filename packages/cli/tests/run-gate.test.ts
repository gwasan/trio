import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { createTempDir, deleteTempDir } from "../../../platform/gate/src/temp-dir.ts";
import { addTeam } from "../src/add-team.ts";
import { createApp } from "../src/new-app.ts";
import { trioRootFrom } from "../src/version.ts";

const trio = trioRootFrom(import.meta.url);

function run(
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): { status: number | null; output: string } {
  const result = spawnSync(command, [...args], {
    cwd,
    encoding: "utf8",
    env,
    timeout: 240_000,
    maxBuffer: 20 * 1024 * 1024,
  });
  return { status: result.status, output: `${result.stdout ?? ""}\n${result.stderr ?? ""}` };
}

test("trio run with the fake provider then pnpm gate exits 0", { timeout: 300_000 }, () => {
  const compiled = run(process.execPath, [join(trio, "spikes/runtime/node_modules/typescript/bin/tsc"), "-p", "tsconfig.json"], join(trio, "spikes/runtime"), process.env);
  assert.equal(compiled.status, 0, compiled.output);
  const dir = createTempDir("trio-run-gate-");
  const link = join(dir, "node_modules/trio");
  const types = join(dir, "node_modules/@types/node");
  try {
    assert.equal(createApp(dir), 0);
    mkdirSync(join(dir, "node_modules/@types"), { recursive: true });
    symlinkSync(trio, link, "dir");
    symlinkSync(join(trio, "node_modules/@types/node"), types, "dir");
    assert.equal(addTeam("payments", dir), 0);
    rmSync(link, { recursive: true, force: true });
    symlinkSync(trio, link, "dir");
    const bin = join(dir, "node_modules/.bin");
    mkdirSync(bin, { recursive: true });
    const shim = join(bin, "trio");
    writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${join(trio, "packages/cli/bin/trio.js")}" "$@"\n`);
    chmodSync(shim, 0o755);
    const env: NodeJS.ProcessEnv = { ...process.env, TRIO_BEDROCK_MODE: "fake" };
    const schema = join(trio, ".venv/bin/check-jsonschema");
    if (existsSync(schema)) env.TRIO_JSONSCHEMA_BIN = schema;
    const ran = run(process.execPath, [join(trio, "packages/cli/bin/trio.js"), "run", "payments", "add GET /refunds/:id", "--dir", dir], dir, env);
    assert.equal(ran.status, 0, ran.output);
    assert.match(ran.output, /WaitingOwnerYes/);
    const specs = readdirSync(join(dir, "specs/payments")).filter((name) => name.endsWith(".md"));
    assert.equal(specs.length, 1);
    const specName = specs[0];
    assert.ok(specName);
    const spec = readFileSync(join(dir, "specs/payments", specName), "utf8");
    assert.match(spec, /state: "waiting-owner-yes"/);
    assert.match(spec, /screen: false/);
    assert.equal(spec.includes("retry_count"), false);
    assert.equal(spec.includes("checks_locked"), false);
    const gated = run("pnpm", ["gate"], dir, env);
    assert.equal(gated.status, 0, gated.output);
  } finally {
    deleteTempDir(dir);
  }
});

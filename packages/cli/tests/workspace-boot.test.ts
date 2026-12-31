import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { createTempDir, deleteTempDir } from "../../../platform/gate/src/temp-dir.ts";
import { main } from "../src/cli.ts";
import { trioExecArgs, trioRootFrom } from "../src/version.ts";

const trio = trioRootFrom(import.meta.url);
const teams = ["team-a", "team-b", "team-c"] as const;

function installApp(dir: string): NodeJS.ProcessEnv {
  mkdirSync(join(dir, "node_modules/@types"), { recursive: true });
  symlinkSync(trio, join(dir, "node_modules/trio"), "dir");
  symlinkSync(join(trio, "node_modules/@types/node"), join(dir, "node_modules/@types/node"), "dir");
  const bin = join(dir, "node_modules/.bin");
  mkdirSync(bin, { recursive: true });
  const shim = join(bin, "trio");
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${join(trio, "packages/cli/bin/trio.js")}" "$@"\n`);
  chmodSync(shim, 0o755);
  const env: NodeJS.ProcessEnv = { ...process.env };
  const schema = join(trio, ".venv/bin/check-jsonschema");
  if (existsSync(schema)) env.TRIO_JSONSCHEMA_BIN = schema;
  delete env.AWS_PROFILE;
  delete env.AWS_ACCESS_KEY_ID;
  delete env.AWS_SECRET_ACCESS_KEY;
  delete env.AWS_REGION;
  return env;
}

test("a packed trio install runs workspace boot from dist when TypeScript sources are absent", () => {
  const root = createTempDir("trio-packed-boot-");
  try {
    mkdirSync(join(root, "dist/platform/gate/src"), { recursive: true });
    mkdirSync(join(root, "dist/platform/portal/src"), { recursive: true });
    writeFileSync(join(root, "dist/platform/gate/src/workspace-boot.js"), "export {};\n");
    writeFileSync(join(root, "dist/platform/portal/src/server.js"), "export {};\n");
    assert.deepEqual(trioExecArgs(root, "dist/platform/gate/src/workspace-boot.js", "platform/gate/src/workspace-boot.ts"), [
      join(root, "dist/platform/gate/src/workspace-boot.js"),
    ]);
    assert.deepEqual(trioExecArgs(root, "dist/platform/portal/src/server.js", "platform/portal/src/server.ts"), [
      join(root, "dist/platform/portal/src/server.js"),
    ]);
    assert.equal(existsSync(join(root, "platform/gate/src/workspace-boot.ts")), false);
    assert.equal(existsSync(join(root, "platform/portal/src/server.ts")), false);
    const source = createTempDir("trio-source-boot-");
    try {
      mkdirSync(join(source, "platform/gate/src"), { recursive: true });
      writeFileSync(join(source, "platform/gate/src/workspace-boot.ts"), "export {};\n");
      assert.deepEqual(trioExecArgs(source, "dist/platform/gate/src/workspace-boot.js", "platform/gate/src/workspace-boot.ts"), [
        "--experimental-strip-types",
        join(source, "platform/gate/src/workspace-boot.ts"),
      ]);
    } finally {
      deleteTempDir(source);
    }
  } finally {
    deleteTempDir(root);
  }
});

test("trio gate boots an external workspace locally and serves health and team pages", { timeout: 180_000 }, async () => {
  const parent = createTempDir("trio-workspace-boot-");
  const dir = join(parent, "workspace");
  try {
    assert.equal(
      await main(["init", dir, "--teams", teams.join(","), "--target-repo", "example-owner/example-app"]),
      0,
    );
    const env = installApp(dir);
    const gated = spawnSync(process.execPath, [join(trio, "packages/cli/bin/trio.js"), "gate", "--dir", dir], {
      cwd: dir,
      encoding: "utf8",
      env,
      timeout: 180_000,
    });
    const output = `${gated.stdout ?? ""}\n${gated.stderr ?? ""}`;
    assert.equal(gated.status, 0, output);
    assert.match(output, /scripted chat turn: ok/);
    assert.match(output, /workspace boot: ok/);
  } finally {
    deleteTempDir(parent);
  }
});


test("trio gate boots a workspace that has one team", { timeout: 180_000 }, async () => {
  const parent = createTempDir("trio-workspace-boot-one-");
  const dir = join(parent, "workspace");
  try {
    assert.equal(await main(["init", dir, "--teams", "team-a", "--target-repo", "example-owner/example-app"]), 0);
    const env = installApp(dir);
    const gated = spawnSync(process.execPath, [join(trio, "packages/cli/bin/trio.js"), "gate", "--dir", dir], {
      cwd: dir,
      encoding: "utf8",
      env,
      timeout: 180_000,
    });
    const output = `${gated.stdout ?? ""}
${gated.stderr ?? ""}`;
    assert.equal(gated.status, 0, output);
    assert.match(output, /scripted chat turn: not run, the app has one team/);
    assert.match(output, /workspace boot: ok/);
  } finally {
    deleteTempDir(parent);
  }
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { createTempDir, deleteTempDir } from "../../../platform/gate/src/temp-dir.ts";
import { main } from "../src/cli.ts";
import { trioRootFrom } from "../src/version.ts";

const trio = trioRootFrom(import.meta.url);
const teams = ["lookup", "verification", "alerts"] as const;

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

test("trio gate boots an external workspace locally and serves health and team pages", { timeout: 180_000 }, async () => {
  const parent = createTempDir("trio-workspace-boot-");
  const dir = join(parent, "workspace");
  try {
    assert.equal(
      await main(["init", dir, "--teams", teams.join(","), "--target-repo", "gwasan/trio-demo-truecontact"]),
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
    assert.match(output, /workspace boot: ok/);
  } finally {
    deleteTempDir(parent);
  }
});

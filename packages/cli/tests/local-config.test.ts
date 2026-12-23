import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { parse, stringify } from "yaml";

import { checkJsonschemaBin, validateSchema } from "../../../platform/gate/src/check-config.ts";
import { createTempDir, deleteTempDir } from "../../../platform/gate/src/temp-dir.ts";
import { appOverlayProblems } from "../src/check.ts";
import { createApp } from "../src/new-app.ts";
import { trioRootFrom } from "../src/version.ts";

const trio = trioRootFrom(import.meta.url);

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
  return env;
}

test("a local-only trio.config.yaml with no aws block passes schema validation and trio gate", { timeout: 180_000 }, () => {
  const dir = createTempDir("trio-local-config-");
  try {
    assert.equal(createApp(dir), 0);
    const file = join(dir, "trio.config.yaml");
    const document = parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    delete document.aws;
    delete document.region;
    writeFileSync(file, stringify(document));
    const bin = checkJsonschemaBin(trio);
    const schema = validateSchema(bin, join(trio, "config/schema/app.schema.json"), file);
    assert.equal(schema.ok, true, schema.message);
    assert.deepEqual(appOverlayProblems(trio, dir), []);
    const env = installApp(dir);
    const gated = spawnSync(process.execPath, [join(trio, "packages/cli/bin/trio.js"), "gate", "--dir", dir], {
      cwd: dir,
      encoding: "utf8",
      env,
      timeout: 180_000,
    });
    assert.equal(gated.status, 0, `${gated.stdout ?? ""}\n${gated.stderr ?? ""}`);
  } finally {
    deleteTempDir(dir);
  }
});

test("an aws block that is present is still rejected when it is not a mapping", () => {
  const dir = createTempDir("trio-aws-invalid-");
  try {
    assert.equal(createApp(dir), 0);
    const file = join(dir, "trio.config.yaml");
    const document = parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    document.aws = "sydney";
    writeFileSync(file, stringify(document));
    const problems = appOverlayProblems(trio, dir).join("\n");
    assert.match(problems, /aws/);
  } finally {
    deleteTempDir(dir);
  }
});

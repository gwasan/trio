import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";

import { repoRoot } from "../src/repo-root.ts";

const root = repoRoot(import.meta.url);
const bin = join(root, "node_modules/.bin/depcruise");
const config = join(root, "platform/lint/dependency-cruiser.cjs");

function cruise(fixture: string, entry = "apis") {
  return spawnSync(bin, ["--config", config, "--output-type", "err-long", entry], {
    cwd: join(root, "platform/lint/fixtures", fixture),
    encoding: "utf8",
    env: { ...process.env, NODE_PATH: join(root, "node_modules") },
  });
}

test("an import of another team's internal file fails and names the fix", () => {
  const result = cruise("illegal-internal-import");
  const output = `${result.stdout}\n${result.stderr}`;
  const flat = output.replaceAll(/\s+/g, " ");
  assert.notEqual(result.status, 0, output);
  assert.match(flat, /no-cross-team-internal/);
  assert.match(
    flat,
    /Fix: import the other team only through its public entry point \(apis\/<team>\/src\/index\.ts or screens\/<team>\/src\/index\.ts\)\./,
  );
});

test("an import through the other team's public entry point passes", () => {
  const result = cruise("legal-public-entry");
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});

test("platform code cannot import from spikes", () => {
  const result = cruise("platform-imports-spike", "platform");
  const flat = `${result.stdout}\n${result.stderr}`.replaceAll(/\s+/g, " ");
  assert.notEqual(result.status, 0, flat);
  assert.match(flat, /no-platform-import-from-spikes/);
  assert.match(flat, /Fix: platform code must not import from spikes/);
});

test("createRequire cannot load another team's internal file", () => {
  const result = cruise("create-require-internal");
  const flat = `${result.stdout}\n${result.stderr}`.replaceAll(/\s+/g, " ");
  assert.notEqual(result.status, 0, flat);
  assert.match(flat, /createRequire/);
  assert.match(flat, /Fix:/);
});

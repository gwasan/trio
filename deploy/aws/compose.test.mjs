import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const compose = readFileSync(join(root, "deploy/compose.yaml"), "utf8");

test("compose starts the portal, memory, and the three runtime roles from configurable images", () => {
  for (const name of ["portal:", "memory:", "chief-of-staff:", "engineer:", "tester:"]) {
    assert.match(compose, new RegExp(`^  ${name}$`, "m"));
  }
  assert.match(compose, /TRIO_PORTAL_IMAGE:-trio-portal:local/);
  assert.match(compose, /TRIO_MEMORY_IMAGE:-trio-memory:local/);
  assert.match(compose, /TRIO_RUNTIME_IMAGE:-trio-runtime-chief:local/);
  assert.match(compose, /TRIO_RUNTIME_IMAGE:-trio-runtime-engineer:local/);
  assert.match(compose, /TRIO_RUNTIME_IMAGE:-trio-runtime-tester:local/);
  assert.match(compose, /TRIO_PROVIDER:-fake/);
  assert.match(compose, /\/config\/base\.yaml/);
  assert.match(compose, /dockerfile: deploy\/Dockerfile/);
  assert.match(compose, /dockerfile: deploy\/aws\/memory\.Dockerfile/);
  assert.match(compose, /dockerfile: deploy\/runtime\/Dockerfile/);
  for (const port of [8080, 8000, 8091, 8092, 8093]) {
    assert.match(compose, new RegExp(`127\\.0\\.0\\.1:${port}/health`));
  }
});

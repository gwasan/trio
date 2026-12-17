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
  assert.match(compose, /MEMORY_FILE: \/data\/memory\.sqlite/);
  assert.equal(compose.includes("memory.json"), false);
  assert.match(compose, /dockerfile: deploy\/runtime\/Dockerfile/);
  for (const [name, port] of [
    ["portal", 8080],
    ["memory", 8000],
    ["chief-of-staff", 8091],
    ["engineer", 8092],
    ["tester", 8093],
  ]) {
    const exact = `fetch('http://127.0.0.1:${port}/health')`;
    assert.ok(compose.includes(exact), `${name} healthcheck must request /health exactly`);
    assert.equal(compose.includes(`127.0.0.1:${port}/healthz`), false, `${name} must not use /healthz`);
  }
});

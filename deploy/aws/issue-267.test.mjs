import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { renderStack } from "../../template/app/deploy/app-stack.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../..");
const cacheMount = "package-cache:/home/node/.cache/packages";

function serviceBlock(compose, name) {
  const start = compose.indexOf("\n  " + name + ":\n");
  assert.notEqual(start, -1, name);
  const rest = compose.slice(start + 1);
  const next = rest.slice(1).search(/\n(?:  [a-z][a-z0-9-]*:|volumes:)/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

test("#267 generated stack mounts a persistent package cache in the agent container", () => {
  const rendered = renderStack({
    appName: "sample",
    teams: ["alpha"],
    host: "example.com",
    region: "ap-southeast-2",
    modelId: "example.model-v1:0",
  });
  const agent = serviceBlock(rendered.compose, "agent");
  assert.equal(agent.includes("- " + cacheMount), true);
  assert.equal(agent.includes("PNPM_STORE_DIR: /home/node/.cache/packages/pnpm-store"), true);
  assert.equal(agent.includes("npm_config_cache: /home/node/.cache/packages/npm"), true);
  assert.match(rendered.compose, /\nvolumes:\n(?:  [a-z-]+:\n)*  package-cache:\n/);
});

test("#267 framework compose files mount the persistent package cache in every agent role", () => {
  const local = readFileSync(join(root, "deploy/compose.yaml"), "utf8");
  for (const role of ["chief-of-staff", "engineer", "tester"]) {
    const block = serviceBlock(local, role);
    assert.equal(block.includes("<<: *runtime"), true, role);
  }
  const anchor = local.slice(local.indexOf("x-runtime: &runtime"), local.indexOf("\nservices:"));
  assert.equal(anchor.includes("- " + cacheMount), true);
  assert.equal(anchor.includes("PNPM_STORE_DIR: /home/node/.cache/packages/pnpm-store"), true);
  assert.equal(anchor.includes("npm_config_cache: /home/node/.cache/packages/npm"), true);
  assert.match(local, /\nvolumes:\n(?:  [a-z-]+:\n)*  package-cache:\n/);

  const aws = readFileSync(join(root, "deploy/aws/compose.yaml"), "utf8");
  for (const role of ["agent-chief-of-staff", "agent-engineer", "agent-tester"]) {
    const block = serviceBlock(aws, role);
    assert.equal(block.includes("- " + cacheMount), true, role);
    assert.equal(block.includes("PNPM_STORE_DIR: /home/node/.cache/packages/pnpm-store"), true, role);
    assert.equal(block.includes("npm_config_cache: /home/node/.cache/packages/npm"), true, role);
  }
  assert.match(aws, /\nvolumes:\n(?:  [a-z-]+:\n)*  package-cache:\n/);
});

test("#267 agent images let the node user write the package cache volume", () => {
  for (const file of ["template/app/deploy/agent.Dockerfile", "deploy/aws/agent.Dockerfile", "deploy/runtime/Dockerfile"]) {
    const text = readFileSync(join(root, file), "utf8");
    const mkdir = text.indexOf("mkdir -p /home/node/.cache/packages && chown -R node:node /home/node/.cache");
    assert.notEqual(mkdir, -1, file);
    assert.equal(mkdir < text.indexOf("USER node"), true, file);
  }
});

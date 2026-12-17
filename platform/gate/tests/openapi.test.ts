import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { gateSteps } from "../../../packages/cli/src/gate-steps.ts";
import { breakingProblems, openApiProblems, specFileProblems, spectralProblems } from "../src/check-openapi.ts";
import { repoRoot } from "../src/repo-root.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";

const root = repoRoot(import.meta.url);

const valid = `openapi: 3.0.3
info:
  title: Payments
  version: 0.0.1
  description: Fake payments for the mutation.
paths:
  /v1/payments:
    get:
      operationId: listPayments
      responses:
        "200":
          description: Seeded test payments.
          content:
            application/json:
              schema:
                type: object
                required: [id, amount]
                properties:
                  id:
                    type: string
                  amount:
                    type: integer
`;

function removed(version: string): string {
  return valid.replace("version: 0.0.1", `version: ${version}`).replace("required: [id, amount]", "required: [id]").replace(
    `                  amount:
                    type: integer
`,
    "",
  );
}

function withFile(text: string): { dir: string; file: string } {
  const dir = createTempDir("trio-openapi-");
  const file = join(dir, "openapi.yaml");
  writeFileSync(file, text);
  return { dir, file };
}

test("an invalid OpenAPI document fails Spectral", () => {
  const written = withFile(`openapi: 3.0.3
info:
  title: Broken
  version: 0.0.1
paths:
  /health:
    get:
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema:
                type: not-a-type
`);
  try {
    const problems = spectralProblems(root, written.file);
    assert.equal(problems.length > 0, true);
    assert.match(problems.join("\n"), /Fix:/);
    assert.match(problems.join("\n"), /oas3-schema/);
  } finally {
    deleteTempDir(written.dir);
  }
});

test("a removed response field without a major version bump fails oasdiff", () => {
  const base = withFile(valid);
  const revision = withFile(removed("0.0.1"));
  try {
    const problems = breakingProblems(base.file, revision.file);
    assert.equal(problems.length > 0, true);
    assert.match(problems.join("\n"), /Fix:/);
    assert.match(problems.join("\n"), /versioning policy: violated/);
  } finally {
    deleteTempDir(base.dir);
    deleteTempDir(revision.dir);
  }
});

test("a removed response field is allowed when the major version increases", () => {
  const base = withFile(valid);
  const revision = withFile(removed("1.0.0"));
  try {
    assert.deepEqual(breakingProblems(base.file, revision.file), []);
  } finally {
    deleteTempDir(base.dir);
    deleteTempDir(revision.dir);
  }
});

test("the committed OpenAPI documents pass Spectral and oasdiff", () => {
  assert.deepEqual(openApiProblems(root, process.env), []);
});

test("deleting a team's openapi.yaml fails the gate", () => {
  const dir = createTempDir("trio-openapi-missing-");
  try {
    mkdirSync(join(dir, "apps", "payments", "api"), { recursive: true });
    const problems = openApiProblems(dir, {});
    assert.match(problems.join("\n"), /apps\/payments\/api\/openapi\.yaml/);
  } finally {
    deleteTempDir(dir);
  }
});

test("openapi.json is rejected", () => {
  const dir = createTempDir("trio-openapi-json-");
  try {
    const team = join(dir, "apps", "payments", "api");
    mkdirSync(team, { recursive: true });
    writeFileSync(join(team, "openapi.yaml"), "openapi: 3.0.3\n");
    writeFileSync(join(team, "openapi.json"), "{}\n");
    const problems = specFileProblems(dir);
    assert.match(problems.join("\n"), /remove apps\/payments\/api\/openapi\.json/);
    assert.equal(problems.some((problem) => problem.includes("add apps/payments/api/openapi.yaml")), false);
  } finally {
    deleteTempDir(dir);
  }
});

test("the gate runs the OpenAPI check", () => {
  const commands = gateSteps.map((step) => [step.command, ...step.args].join(" "));
  const openapi = commands.findIndex((command) => command === "pnpm openapi:check");
  const secrets = commands.findIndex((command) => command === "pnpm config:check");
  const ownership = commands.findIndex((command) => command === "pnpm ownership");
  assert.ok(openapi > secrets && openapi < ownership);
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    scripts: { gate: string; "openapi:check": string };
  };
  assert.match(pkg.scripts.gate, /packages\/cli\/src\/check\.ts/);
  assert.match(pkg.scripts["openapi:check"], /check-openapi\.ts/);
  const workflow = readFileSync(join(root, ".github/workflows/gate.yml"), "utf8");
  assert.match(workflow, /run: pnpm gate/);
  assert.match(workflow, /BASE_SHA:/);
});

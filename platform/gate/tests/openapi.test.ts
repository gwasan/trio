import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { breakingProblems, openApiProblems, spectralProblems } from "../src/check-openapi.ts";
import { repoRoot } from "../src/repo-root.ts";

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
  const dir = mkdtempSync(join(tmpdir(), "trio-openapi-"));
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
    rmSync(written.dir, { recursive: true, force: true });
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
    rmSync(base.dir, { recursive: true, force: true });
    rmSync(revision.dir, { recursive: true, force: true });
  }
});

test("a removed response field is allowed when the major version increases", () => {
  const base = withFile(valid);
  const revision = withFile(removed("1.0.0"));
  try {
    assert.deepEqual(breakingProblems(base.file, revision.file), []);
  } finally {
    rmSync(base.dir, { recursive: true, force: true });
    rmSync(revision.dir, { recursive: true, force: true });
  }
});

test("the committed OpenAPI documents pass Spectral and oasdiff", () => {
  assert.deepEqual(openApiProblems(root, process.env), []);
});

test("the gate runs the OpenAPI check", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: { gate: string } };
  assert.match(pkg.scripts.gate, /openapi:check/);
  const workflow = readFileSync(join(root, ".github/workflows/gate.yml"), "utf8");
  assert.match(workflow, /pnpm openapi:check/);
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { gateSteps } from "../../../packages/cli/src/gate-steps.ts";
import { repoRoot } from "../src/repo-root.ts";
import {
  ciDivergenceProblems,
  loadRunnerToolchain,
  preflightProblems,
  type ToolchainProbe,
} from "../src/runner-toolchain.ts";

const root = repoRoot(import.meta.url);
const declaration = loadRunnerToolchain(root);
const workflow = readFileSync(join(root, ".github/workflows/gate.yml"), "utf8");

function readyProbe(): ToolchainProbe {
  return {
    nodeVersion: "v22.24.0",
    pnpmVersion: declaration.pnpm,
    pythonVersion: "3.12.3",
    checkJsonschema: true,
    awsRegion: declaration.awsRegion,
    credentialNames: [],
    docker: true,
    gitWritable: true,
    oasdiff: true,
    gitleaks: true,
    playwrightChromium: true,
  };
}

test("a tool added to CI but not to the declaration fails", () => {
  const mutated = workflow.replace(
    "run: node --experimental-strip-types platform/gate/src/setup-runner-toolchain.ts",
    "run: |\n          node --experimental-strip-types platform/gate/src/setup-runner-toolchain.ts\n          sudo apt-get install -y jq",
  );
  const problems = ciDivergenceProblems(mutated, declaration).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /jq/);
});

test("a missing local tool fails the preflight with a clear Fix line", () => {
  const problems = preflightProblems(declaration, { ...readyProbe(), pythonVersion: undefined, checkJsonschema: false });
  assert.equal(problems.some((line) => line.startsWith("Fix: Python 3 is required")), true, problems.join("\n"));
  const ran = spawnSync(process.execPath, ["--experimental-strip-types", "platform/gate/src/check-runner-toolchain.ts"], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, AWS_REGION: "" },
  });
  assert.notEqual(ran.status, 0);
  assert.match(`${ran.stdout ?? ""}${ran.stderr ?? ""}`, /Fix: AWS_REGION must be/);
});

test("the CI tests job and the declaration agree", () => {
  assert.deepEqual(ciDivergenceProblems(workflow, declaration), []);
  const ran = spawnSync(process.execPath, ["--experimental-strip-types", "platform/gate/src/check-runner-toolchain-ci.ts"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(ran.status, 0, `${ran.stdout ?? ""}${ran.stderr ?? ""}`);
  assert.match(`${ran.stdout ?? ""}`, /runner-toolchain-ci: ok/);
});

test("the gate runs the runner toolchain checks", () => {
  assert.equal(gateSteps.some((step) => step.name === "runner-toolchain"), true);
  assert.equal(gateSteps.some((step) => step.name === "runner-toolchain-ci"), true);
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
  assert.match(pkg.scripts["runner-toolchain"] ?? "", /check-runner-toolchain\.ts/);
  assert.match(pkg.scripts["runner-toolchain:ci"] ?? "", /check-runner-toolchain-ci\.ts/);
  assert.match(workflow, /setup-runner-toolchain\.ts/);
  assert.match(workflow, /TRIO_GATE_STEPS: runner-toolchain,tests/);
  assert.match(workflow, /TRIO_GATE_STEPS: runner-toolchain-ci,/);
});

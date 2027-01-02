import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { gateSteps } from "../../../packages/cli/src/gate-steps.ts";
import { repoRoot } from "../src/repo-root.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";
import {
  ciDivergenceProblems,
  gitWritable,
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
    turbo: true,
    lintModules: true,
    oasdiff: true,
    gitleaks: true,
    playwrightChromium: true,
    userNamespaces: true,
    fonts: { present: declaration.fontPackages, systemUi: "Noto Sans", sansSerif: "Noto Sans", listed: 3 },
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

function preflightWith(env: NodeJS.ProcessEnv): { status: number | null; out: string } {
  const ran = spawnSync(process.execPath, ["--experimental-strip-types", "platform/gate/src/check-runner-toolchain.ts"], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, AWS_REGION: declaration.awsRegion, ...env },
  });
  return { status: ran.status, out: `${ran.stdout ?? ""}${ran.stderr ?? ""}` };
}

test("a missing declared font package fails the preflight with a clear Fix line", () => {
  assert.deepEqual(declaration.fontPackages, ["fonts-liberation", "fonts-dejavu-core", "fonts-noto-core"]);
  const bin = createTempDir("trio-toolchain-fonts-");
  try {
    const stub = join(bin, "dpkg-query");
    writeFileSync(stub, '#!/bin/sh\nfor arg in "$@"; do [ "$arg" = fonts-noto-core ] && exit 1; done\nexec /usr/bin/dpkg-query "$@"\n');
    chmodSync(stub, 0o755);
    const ran = preflightWith({ PATH: `${bin}:${process.env.PATH ?? ""}` });
    assert.equal(ran.status, 1, ran.out);
    assert.match(ran.out, /^Fix: declared font packages are missing: fonts-noto-core\./m);
  } finally {
    deleteTempDir(bin);
  }
});

test("fonts that fontconfig cannot resolve fail the preflight with a clear Fix line", () => {
  const dir = createTempDir("trio-toolchain-nofonts-");
  try {
    const config = join(dir, "fonts.conf");
    writeFileSync(config, `<?xml version="1.0"?><fontconfig><dir>${join(dir, "none")}</dir><cachedir>${join(dir, "cache")}</cachedir></fontconfig>\n`);
    const ran = preflightWith({ FONTCONFIG_FILE: config });
    assert.equal(ran.status, 1, ran.out);
    assert.match(ran.out, /^Fix: fc-match sans-serif resolved to no font/m);
    assert.match(ran.out, /^Fix: fc-match system-ui resolved to no font/m);
    assert.match(ran.out, /^Fix: fc-list found no fonts/m);
    assert.match(ran.out, /^Fix: declared font packages are missing: fonts-liberation, fonts-dejavu-core, fonts-noto-core\./m);
  } finally {
    deleteTempDir(dir);
  }
});

test("the font preflight runs before the tests in CI", () => {
  const names = gateSteps.map((step) => step.name);
  assert.ok(names.indexOf("runner-toolchain") >= 0 && names.indexOf("runner-toolchain") < names.indexOf("tests"));
  const setup = "      - name: Set up runner toolchain\n        run: node --experimental-strip-types platform/gate/src/setup-runner-toolchain.ts\n";
  const at = workflow.lastIndexOf(setup);
  assert.ok(at > workflow.indexOf(setup));
  const mutated = workflow.slice(0, at) + workflow.slice(at + setup.length);
  assert.match(ciDivergenceProblems(mutated, declaration).join("\n"), /Fix: CI browser job does not run the runner toolchain setup before the gate/);
});

test("a missing user namespace fails the preflight with a clear Fix line", () => {
  const problems = preflightProblems(declaration, { ...readyProbe(), userNamespaces: false });
  assert.equal(problems.some((line) => line.startsWith("Fix: unprivileged user namespaces are required")), true, problems.join("\n"));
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

test("an env var CI sets that the declaration lacks fails", () => {
  const mutated = workflow.replace(
    "TRIO_PNPM_STORE: ${{ runner.temp }}/trio-pnpm-shared-store",
    "TRIO_PNPM_STORE: ${{ runner.temp }}/trio-pnpm-shared-store\n          TRIO_UNDECLARED_TOOL: \"1\"",
  );
  const problems = ciDivergenceProblems(mutated, declaration).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /TRIO_UNDECLARED_TOOL/);
});

test("a linked git worktree reports a writable git directory", () => {
  const parent = createTempDir("trio-toolchain-git-");
  const worktree = join(parent, "linked");
  try {
    assert.equal(spawnSync("git", ["init", "-q", "-b", "main"], { cwd: parent }).status, 0);
    writeFileSync(join(parent, "README"), "seed\n");
    assert.equal(spawnSync("git", ["-C", parent, "add", "README"]).status, 0);
    assert.equal(spawnSync("git", ["-C", parent, "-c", "user.name=trio", "-c", "user.email=trio@localhost", "commit", "-q", "-m", "seed"]).status, 0);
    assert.equal(spawnSync("git", ["-C", parent, "worktree", "add", "-q", worktree]).status, 0);
    assert.equal(gitWritable(worktree), true);
  } finally {
    spawnSync("git", ["-C", parent, "worktree", "remove", "--force", worktree]);
    deleteTempDir(parent);
  }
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

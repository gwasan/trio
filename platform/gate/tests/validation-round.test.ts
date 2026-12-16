import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { repoRoot } from "../src/repo-root.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";

const root = repoRoot(import.meta.url);
const script = join(root, "scripts/validation-round.sh");
const steps = [
  "teardown-previous",
  "create-app",
  "add-team-payments",
  "add-team-orders",
  "add-team-catalog",
  "add-team-accounts",
  "add-team-support",
  "trio-check",
  "deploy",
  "smoke",
  "local-run",
  "teardown-after",
];

function stub(dir: string, name: string, marker: string): void {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\necho called >> "${marker}"\nexit 99\n`, "utf8");
  chmodSync(path, 0o755);
}

test("a dry run records the commit and does not call aws, docker, or trio", () => {
  const bin = createTempDir("trio-round-bin-");
  const called = join(bin, "called");
  const evidencePath = join(root, "evidence/round-1.json");
  try {
    for (const name of ["aws", "docker", "tofu", "terraform", "trio", "create-trio"]) stub(bin, name, called);
    const result = spawnSync("bash", [script, "--dry-run", "1"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, TRIO_AWS_PROFILE: "" },
    });
    assert.equal(result.status, 0, result.stderr);
    const evidence = JSON.parse(readFileSync(evidencePath, "utf8")) as {
      round: number;
      dry_run: boolean;
      status: string;
      trio_commit: string;
      steps: { name: string; status: string; detail: string }[];
      gaps: unknown[];
    };
    assert.equal(evidence.round, 1);
    assert.equal(evidence.dry_run, true);
    assert.equal(evidence.status, "pass");
    assert.equal(evidence.trio_commit.length, 40);
    assert.deepEqual(
      evidence.steps.map((step) => step.name),
      steps,
    );
    assert.ok(evidence.steps.every((step) => step.status === "pass" && step.detail === "dry-run"));
    assert.deepEqual(evidence.gaps, []);
    assert.equal(existsSync(called), false);
  } finally {
    rmSync(evidencePath, { force: true });
    deleteTempDir(bin);
  }
});

test("a real round fails when the AWS profile is unset", () => {
  const bin = createTempDir("trio-round-real-");
  const awsCalled = join(bin, "aws-called");
  const evidencePath = join(root, "evidence/round-2.json");
  try {
    stub(bin, "aws", awsCalled);
    stub(bin, "docker", join(bin, "docker-called"));
    const result = spawnSync("bash", [script, "2"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, TRIO_AWS_PROFILE: "" },
    });
    assert.notEqual(result.status, 0, result.stderr);
    const evidence = JSON.parse(readFileSync(evidencePath, "utf8")) as {
      dry_run: boolean;
      status: string;
      steps: { name: string; status: string; detail: string }[];
      gaps: string[];
    };
    assert.equal(evidence.dry_run, false);
    assert.equal(evidence.status, "fail");
    assert.equal(evidence.steps[0]?.status, "fail");
    assert.match(evidence.steps[0]?.detail ?? "", /TRIO_AWS_PROFILE/);
    assert.ok(evidence.steps.every((step) => step.status !== "skip"));
    assert.match(evidence.gaps.join("\n"), /TRIO_AWS_PROFILE/);
    assert.equal(existsSync(awsCalled), false);
  } finally {
    rmSync(evidencePath, { force: true });
    deleteTempDir(bin);
  }
});

test("deploy fails on a generated identities list and does not skip", () => {
  const bin = createTempDir("trio-round-deploy-");
  const awsCalled = join(bin, "aws-called");
  const evidencePath = join(root, "evidence/round-3.json");
  try {
    stub(bin, "aws", awsCalled);
    stub(bin, "docker", join(bin, "docker-called"));
    const result = spawnSync("bash", [script, "3"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, TRIO_AWS_PROFILE: "round-test" },
    });
    assert.notEqual(result.status, 0, result.stderr);
    const evidence = JSON.parse(readFileSync(evidencePath, "utf8")) as {
      status: string;
      steps: { name: string; status: string; detail: string }[];
    };
    const deploy = evidence.steps.find((step) => step.name === "deploy");
    assert.equal(deploy?.status, "fail");
    assert.match(deploy?.detail ?? "", /deploy failed/);
    assert.match(deploy?.detail ?? "", /list item/);
    assert.ok(evidence.steps.every((step) => step.status !== "skip"));
    assert.equal(existsSync(awsCalled), false);
  } finally {
    rmSync(evidencePath, { force: true });
    deleteTempDir(bin);
  }
});

test("usage without a round exits 2", () => {
  const result = spawnSync("bash", [script], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 2);
});

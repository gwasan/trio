import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
      trio_version: string;
      steps: { name: string; status: string; detail: string }[];
      gaps: unknown[];
    };
    assert.equal(evidence.round, 1);
    assert.equal(evidence.dry_run, true);
    assert.equal(evidence.status, "dry-run");
    assert.equal(evidence.trio_commit.length, 40);
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
    assert.equal(evidence.trio_version, `${pkg.version}+${evidence.trio_commit}`);
    assert.deepEqual(
      evidence.steps.map((step) => step.name),
      steps,
    );
    assert.ok(evidence.steps.every((step) => step.status === "dry-run" && step.detail === "dry-run"));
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

test("deploy fails when the AWS profile round-test is missing and does not skip", () => {
  const bin = createTempDir("trio-round-deploy-");
  const awsCalled = join(bin, "aws-called");
  const evidencePath = join(root, "evidence/round-3.json");
  const bare = join(bin, "repo.git");
  const work = join(bin, "seed");
  const url = "https://github.com/gwasan/trio.git";
  try {
    mkdirSync(work, { recursive: true });
    const git = (args: string[], cwd?: string) => {
      const seeded = spawnSync("git", args, { cwd, encoding: "utf8" });
      assert.equal(seeded.status, 0, seeded.stderr);
    };
    git(["init", "--bare", "-b", "main", bare]);
    git(["init", "-b", "main", work]);
    git(["config", "user.email", "dev@example.invalid"], work);
    git(["config", "user.name", "dev"], work);
    git(["commit", "--allow-empty", "-m", "init"], work);
    git(["remote", "add", "origin", bare], work);
    git(["push", "origin", "HEAD:refs/heads/main"], work);
    stub(bin, "aws", awsCalled);
    stub(bin, "docker", join(bin, "docker-called"));
    const result = spawnSync("bash", [script, "3"], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        TRIO_AWS_PROFILE: "round-test",
        TRIO_GIT_URL: url,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: `url.${bare}/.insteadOf`,
        GIT_CONFIG_VALUE_0: url,
        GIT_TERMINAL_PROMPT: "0",
      },
    });
    assert.notEqual(result.status, 0, result.stderr);
    const evidence = JSON.parse(readFileSync(evidencePath, "utf8")) as {
      status: string;
      steps: { name: string; status: string; detail: string }[];
    };
    const deploy = evidence.steps.find((step) => step.name === "deploy");
    assert.equal(deploy?.status, "fail");
    assert.match(deploy?.detail ?? "", /deploy failed: Error: failed to get shared config profile, round-test/);
    assert.ok(evidence.steps.every((step) => step.status !== "skip"));
  } finally {
    rmSync(evidencePath, { force: true });
    deleteTempDir(bin);
  }
});

test("read-config rejects an empty teams list and the round records that message", { timeout: 180_000 }, () => {
  const bin = createTempDir("trio-round-read-config-");
  const evidencePath = join(root, "evidence/round-4.json");
  const config = join(root, "template/app/trio.config.yaml");
  const tfvars = join(root, "deploy/aws/.generated/terraform.tfvars.json");
  const sentinel = "sentinel-round-read-config\n";
  const previous = existsSync(tfvars) ? readFileSync(tfvars) : undefined;
  try {
    mkdirSync(join(tfvars, ".."), { recursive: true });
    writeFileSync(tfvars, sentinel);
    stub(bin, "aws", join(bin, "aws-called"));
    stub(bin, "docker", join(bin, "docker-called"));
    const result = spawnSync("bash", [script, "4"], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        TRIO_AWS_PROFILE: "round-test",
        TRIO_DEPLOY_CONFIG: config,
      },
    });
    assert.notEqual(result.status, 0, result.stderr);
    const evidence = JSON.parse(readFileSync(evidencePath, "utf8")) as {
      status: string;
      steps: { name: string; status: string; detail: string }[];
    };
    const deploy = evidence.steps.find((step) => step.name === "deploy");
    assert.equal(deploy?.status, "fail");
    assert.match(deploy?.detail ?? "", /deploy failed: Fix: teams must be a non-empty list\./);
    assert.equal((deploy?.detail ?? "").includes("failed to get shared config profile"), false);
    assert.equal(readFileSync(tfvars, "utf8"), sentinel);
    assert.ok(evidence.steps.every((step) => step.status !== "skip"));
  } finally {
    if (previous === undefined) rmSync(tfvars, { force: true });
    else writeFileSync(tfvars, previous);
    rmSync(evidencePath, { force: true });
    deleteTempDir(bin);
  }
});

function pathWithout(dir: string, blocked: ReadonlySet<string>): string {
  for (const entry of (process.env.PATH ?? "").split(":")) {
    if (entry === "" || !existsSync(entry)) continue;
    let names: string[];
    try {
      names = readdirSync(entry);
    } catch {
      continue;
    }
    for (const name of names) {
      if (blocked.has(name) || existsSync(join(dir, name))) continue;
      try {
        symlinkSync(join(entry, name), join(dir, name));
      } catch {
        // A directory entry that is not a command stays off this path.
      }
    }
  }
  return dir;
}

test("a real round with aws or docker missing fails teardown, deploy, and the local run", { timeout: 180_000 }, () => {
  const bin = createTempDir("trio-round-missing-");
  const evidencePath = join(root, "evidence/round-4.json");
  try {
    const result = spawnSync("bash", [script, "4"], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: pathWithout(bin, new Set(["aws", "docker"])),
        TRIO_AWS_PROFILE: "round-test",
      },
    });
    assert.notEqual(result.status, 0, result.stderr);
    const evidence = JSON.parse(readFileSync(evidencePath, "utf8")) as {
      steps: { name: string; status: string; detail: string }[];
    };
    for (const name of ["teardown-previous", "deploy", "local-run", "teardown-after"]) {
      const step = evidence.steps.find((item) => item.name === name);
      assert.equal(step?.status, "fail", `${name} ${step?.detail ?? ""}`);
    }
    assert.match(evidence.steps.find((step) => step.name === "teardown-previous")?.detail ?? "", /aws is not installed/);
    assert.match(evidence.steps.find((step) => step.name === "deploy")?.detail ?? "", /aws is not installed/);
    assert.match(evidence.steps.find((step) => step.name === "local-run")?.detail ?? "", /docker is not installed/);
    assert.ok(evidence.steps.every((step) => step.status !== "skip"));
  } finally {
    rmSync(evidencePath, { force: true });
    deleteTempDir(bin);
  }
});

test("usage without a round exits 2", () => {
  const result = spawnSync("bash", [script], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 2);
});

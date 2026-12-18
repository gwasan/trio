import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import fc from "fast-check";

import {
  BUILDX_RELEASE,
  bootPlugins,
  buildxCheckHolds,
  deployBuildxHolds,
  oldDeployBuildxHolds,
  oldUserDataFrom,
  pinnedBuildxProblems,
  readCompute,
  readTemplate,
  renderUserData,
  versionAtLeast,
} from "./buildx-pin.mjs";

const SEED = 20261216;
const RUNS = 100;
const work = mkdtempSync(join(tmpdir(), "trio-buildx-"));
after(() => rmSync(work, { recursive: true, force: true }));

const current = () => renderUserData(readTemplate(), readCompute());
const old = () => {
  const before = oldUserDataFrom(readTemplate(), readCompute());
  return renderUserData(before.template, before.compute);
};

test("rendered user-data pins docker buildx 0.39.1 with the official arm64 and amd64 sha256", () => {
  assert.deepEqual(pinnedBuildxProblems(current()), []);
  assert.equal(versionAtLeast(BUILDX_RELEASE.version), true);
  assert.notDeepEqual(pinnedBuildxProblems(old()), []);
});

test("boot installs the pinned buildx over the Amazon Linux 0.12.2 plugin on arm64 and amd64", () => {
  for (const machine of ["aarch64", "x86_64"]) {
    const boot = bootPlugins({ rendered: current(), machine, workDir: work });
    assert.equal(boot.installError, null, machine);
    assert.equal(boot.pinnedMode, "0o755", machine);
    assert.equal(boot.stockLinksToPinned, true, machine);
    assert.equal(boot.effective, "github.com/docker/buildx v0.39.1 0000000", machine);
    assert.equal(boot.checksBeforeUp, boot.ups, machine);
    assert.equal(deployBuildxHolds(current(), machine, work), true, machine);
  }
});

test("a buildx download that does not match the pinned sha256 stops the boot", () => {
  for (const machine of ["aarch64", "x86_64"]) {
    const boot = bootPlugins({ rendered: current(), machine, workDir: work, tamperBuildx: true });
    assert.match(boot.installError ?? "", /docker buildx checksum did not match/);
    assert.equal(boot.pinnedExists, false);
  }
});

test("the buildx check refuses every version below 0.17.0, including 0.12.2, and a missing plugin", () => {
  for (const reported of [
    "github.com/docker/buildx v0.12.2 48d9a6f",
    "github.com/docker/buildx v0.16.2 abc",
    "github.com/docker/buildx v0.16.9 abc",
    "github.com/docker/buildx v0.8.2 abc",
    "",
  ]) {
    const boot = bootPlugins({ rendered: current(), machine: "aarch64", workDir: work, reported });
    assert.equal(boot.checks.length, 2);
    for (const check of boot.checks) {
      assert.equal(check.ok, false, reported);
      assert.match(check.message, /^Fix: docker buildx is .*needs buildx 0\.17\.0 or later/);
    }
  }
  for (const reported of ["github.com/docker/buildx v0.17.0 abc", "github.com/docker/buildx v0.39.1 abc", "github.com/docker/buildx v1.2.3"]) {
    const boot = bootPlugins({ rendered: current(), machine: "x86_64", workDir: work, reported });
    assert.equal(boot.checks.every((check) => check.ok), true, reported);
  }
});

test("the template before issue 126 left stock buildx 0.12.2 and ran compose build without a check", () => {
  const boot = bootPlugins({ rendered: old(), machine: "aarch64", workDir: work });
  assert.equal(boot.effective, "github.com/docker/buildx v0.12.2");
  assert.equal(boot.hasCheck, false);
  assert.equal(boot.checksBeforeUp, 0);
  assert.equal(oldDeployBuildxHolds(old(), "aarch64", work), false);
});

test("property: pinned buildx is installed and checked on both CPUs, for any reported version", () => {
  const reported = fc.oneof(
    fc.constantFrom(
      "github.com/docker/buildx v0.12.2 48d9a6f",
      "github.com/docker/buildx v0.16.2 abc",
      "github.com/docker/buildx v0.17.0 abc",
      "github.com/docker/buildx v0.39.1 abc",
      "",
    ),
    fc
      .tuple(fc.integer({ min: 0, max: 2 }), fc.integer({ min: 0, max: 40 }), fc.integer({ min: 0, max: 9 }))
      .map(([major, minor, patch]) => "github.com/docker/buildx v" + major + "." + minor + "." + patch + " abc"),
  );
  fc.assert(
    fc.property(fc.constantFrom("aarch64", "x86_64"), reported, fc.constantFrom("0.12.2", "0.11.2"), (machine, text, stock) => {
      assert.equal(deployBuildxHolds(current(), machine, work, stock), true);
      assert.equal(buildxCheckHolds(current(), machine, work, text), true);
    }),
    { seed: SEED, numRuns: RUNS },
  );
});

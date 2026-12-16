import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { repoRoot } from "../../../platform/gate/src/repo-root.ts";
import { gateStepNames, gateSteps, missingMainGateSteps } from "../src/gate-steps.ts";

const root = repoRoot(import.meta.url);
const stepsFile = join(root, "packages/cli/src/gate-steps.ts");

function git(args: readonly string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("git", [...args], { cwd: root, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test("the step parser matches the gate step list", () => {
  assert.deepEqual(gateStepNames(readFileSync(stepsFile, "utf8")), gateSteps.map((step) => step.name));
});

test("dropping a main gate step fails the trial merge check", () => {
  const source = readFileSync(stepsFile, "utf8");
  for (const name of ["lint", "timers", "work-item"]) {
    const dropped = source.replace(`name: "${name}"`, `name: "${name}-dropped"`);
    assert.deepEqual(missingMainGateSteps(source, dropped), [name]);
  }
  assert.deepEqual(missingMainGateSteps(source, source), []);
});

test("a trial merge with main keeps every main gate step", () => {
  const mainRef = git(["rev-parse", "--verify", "origin/main"]);
  assert.equal(mainRef.status, 0, mainRef.stderr);
  const main = git(["show", "origin/main:packages/cli/src/gate-steps.ts"]);
  assert.equal(main.status, 0, main.stderr);
  const mergedTree = git(["merge-tree", "--write-tree", "origin/main", "HEAD"]);
  assert.equal(mergedTree.status, 0, mergedTree.stderr);
  const tree = mergedTree.stdout.trim();
  const merged = git(["show", `${tree}:packages/cli/src/gate-steps.ts`]);
  assert.equal(merged.status, 0, merged.stderr);
  assert.deepEqual(missingMainGateSteps(main.stdout, merged.stdout), []);
});

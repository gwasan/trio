import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { repoRoot } from "../src/repo-root.ts";

const root = repoRoot(import.meta.url);

const workflows = [
  ".github/workflows/gate.yml",
  ".github/workflows/gate-reusable.yml",
  ".github/workflows/release.yml",
];

function steps(workflow: string): string[] {
  return workflow.split(/\n {6}- name: /).slice(1);
}

function gateRunSteps(workflow: string): string[] {
  return steps(workflow).filter((step) => /^\s*run:\s*(?:pnpm gate|pnpm exec trio check)\s*$/m.test(step));
}

test("the gate step gives tflint GITHUB_TOKEN", () => {
  for (const file of workflows) {
    const workflow = readFileSync(join(root, file), "utf8");
    const found = gateRunSteps(workflow);
    assert.ok(found.length > 0, `${file} has no gate step`);
    for (const step of found) {
      assert.match(step, /^\s*GITHUB_TOKEN:\s*\$\{\{\s*github\.token\s*\}\}\s*$/m, file);
      assert.doesNotMatch(step, /echo\b[^\n]*GITHUB_TOKEN|GITHUB_TOKEN[^\n]*echo/);
    }
    assert.match(workflow, /path:\s*~\/\.tflint\.d/);
    assert.match(workflow, /key:\s*tflint-\$\{\{\s*hashFiles\('deploy\/aws\/\.tflint\.hcl'\)\s*\}\}/);
    assert.doesNotMatch(workflow, /actions:\s*write/);
  }
});

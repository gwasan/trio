import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { platformDriftProblems } from "../src/platform-drift.ts";
import { repoRoot } from "../src/repo-root.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";

const root = repoRoot(import.meta.url);

test("pnpm-workspace.yaml and config/stacks drift fail with a Fix", () => {
  const dir = createTempDir("trio-platform-drift-");
  try {
    mkdirSync(join(dir, "config/stacks"), { recursive: true });
    writeFileSync(join(dir, "turbo.json"), readFileSync(join(root, "template/app/turbo.json")));
    writeFileSync(join(dir, "pnpm-workspace.yaml"), 'packages:\n  - "apis/*"\n');
    writeFileSync(join(dir, "config/stacks/plain.yaml"), "id: plain\n");
    const problems = platformDriftProblems(dir, root).join("\n");
    assert.match(problems, /Fix: pnpm-workspace\.yaml/);
    assert.match(problems, /Fix: config\/stacks/);
    assert.equal(problems.includes("turbo.json"), false);
    writeFileSync(join(dir, "pnpm-workspace.yaml"), readFileSync(join(root, "template/app/pnpm-workspace.yaml"), "utf8").replace(
      "  trio: true\n",
      '  "trio@git+https://github.com/gwasan/trio.git": true\n',
    ));
    assert.equal(platformDriftProblems(dir, root).some((problem) => problem.includes("pnpm-workspace.yaml")), false);
    writeFileSync(join(dir, "pnpm-workspace.yaml"), readFileSync(join(root, "template/app/pnpm-workspace.yaml"), "utf8").replace(
      "  esbuild: true\n",
      "  esbuild: false\n",
    ));
    assert.match(platformDriftProblems(dir, root).join("\n"), /Fix: pnpm-workspace\.yaml/);
  } finally {
    deleteTempDir(dir);
  }
});

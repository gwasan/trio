import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import ts from "typescript";

import { applyMove } from "../../agent-runtime/src/state-machine.ts";
import { bugCases, PROPERTY_RUNS, PROPERTY_SEED, retriesStayBounded, withOwnershipCheck } from "../src/bug-properties.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";
import { repoRoot } from "../src/repo-root.ts";
import { counterexamples, parallelPropertyFiles, watchPropertyFile } from "./property-locks.ts";

watchPropertyFile();

const parallelNames = new Set(Object.values(parallelPropertyFiles).flat());

test("property tests use the fixed seed", () => {
  assert.equal(PROPERTY_SEED, 20261216);
  assert.equal(PROPERTY_RUNS, 100);
  assert.equal(bugCases.length, Object.keys(counterexamples).length);
});

test("removing the retries-left guard fails the retry property", async () => {
  const sourcePath = join(repoRoot(import.meta.url), "platform/agent-runtime/src/state-machine.ts");
  const source = readFileSync(sourcePath, "utf8");
  const start = source.indexOf('if (rule.when === "retries-left")');
  const end = source.indexOf('if (rule.when === "retry-limit-reached")');
  assert.ok(start > 0 && end > start);
  const mutated = `${source.slice(0, start)}${source.slice(end)}`;
  assert.equal(mutated.includes('if (rule.when === "retries-left")'), false);
  const dir = createTempDir("trio-unguarded-");
  try {
    writeFileSync(
      join(dir, "state-machine.mjs"),
      ts.transpileModule(mutated, {
        compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 },
      }).outputText,
    );
    const loaded = (await import(pathToFileURL(join(dir, "state-machine.mjs")).href)) as {
      applyMove: typeof applyMove;
    };
    assert.equal(retriesStayBounded(loaded.applyMove, 3), false);
    assert.equal(retriesStayBounded(applyMove, 3), true);
  } finally {
    deleteTempDir(dir);
  }
});

test("CODEOWNERS properties fail when checkOwnership reports no problems", () => {
  const names = parallelPropertyFiles["bug-properties-owners.test.ts"] ?? [];
  assert.equal(names.length, 3);
  withOwnershipCheck(() => [], () => {
    for (const name of names) {
      const bug = bugCases.find((item) => item.name === name);
      assert.ok(bug);
      assert.throws(() => bug.run(), /Property failed/);
    }
  });
});

for (const bug of bugCases) {
  if (parallelNames.has(bug.name)) continue;
  test(bug.name, () => {
    assert.equal(bug.run(), counterexamples[bug.name]);
  });
}

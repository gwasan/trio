import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import ts from "typescript";

import { applyMove } from "../../agent-runtime/src/state-machine.ts";
import { bugCases, PROPERTY_RUNS, PROPERTY_SEED, retriesStayBounded } from "../src/bug-properties.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";
import { repoRoot } from "../src/repo-root.ts";

const counterexamples: Record<string, string> = {
  "bug: PR2 retries stay within the bound": "[3]",
  "bug: PR3 team tsconfig cannot turn strict off": '["strict"]',
  "bug: PR4 extra CODEOWNERS line": '["*"]',
  "bug: PR4 repeated CODEOWNERS line": '["/platform/"]',
  "bug: PR4 stale approval": '[{"head":"aaaa1","other":"bbbb1"}]',
  "bug: PR4 author approval does not cover another team": '["a"]',
  "bug: PR4 secret value in config": '["value1000"]',
  "bug: PR4 raw token in config": '["AKIA0000000000000000"]',
  "bug: PR4 model ladder order":
    '[["qwen.qwen3-coder-30b-a3b-v1:0","openai.gpt-oss-20b-1:0","openai.gpt-oss-120b-1:0"]]',
  "bug: PR4 overlay cannot set approvals": '["approvals"]',
  "bug: PR4 createRequire cannot cross a team": '["import { createRequire } from \\"node:module\\";\\n"]',
  "bug: PR4 test.only fails the gate": '["test.only"]',
  "bug: PR4 skipped node test": '["test.skip"]',
  "bug: PR5 test.todo fails the gate": '["test.todo"]',
  "bug: PR5 Playwright retries stay at 0": "[1]",
  "bug: PR5 Playwright skip fails the run": "[1]",
  "bug: PR5 shadow CODEOWNERS file": '[".github/CODEOWNERS"]',
  "bug: PR5 dot folder under a team root": '[".hidden"]',
  "bug: PR5 path with dotdot": '["apis/payments/../orders/src/index.ts"]',
  "bug: PR5 cast still bans process": '["(process as any).binding(\\"fs\\")"]',
  "bug: PR5 team file must be TypeScript": '[".cjs"]',
  "bug: PR5 computed import": '["import(\\"node:\\" + \\"fs\\");\\n"]',
  "bug: PR7 duplicate spec ids": '["a"]',
  "bug: PR7 team source without a test": '["a"]',
  "bug: PR9 TLA move outside the yaml list": '["building"]',
  "bug: PR9 deadlock check stays on": '[" "]',
  "bug: PR10 destroy with no state": '["pw100000"]',
  "bug: PR10 outputs do not print a password": '["random_password"]',
  "bug: PR12 spike list matches transitions.yaml": '["Requested"]',
  "bug: PR12 local gate runs TLC": "[false]",
  "bug: PR12 workflow has no actions write": '["  "]',
  "bug: PR13 deleted test does not count": '["a"]',
  "bug: PR13 comment-only test file": '["a"]',
  "bug: PR13 plain rename is not a changed test": '["a"]',
  "bug: PR13 MD and specs root duplicates": '[{"id":"a","kind":"MD"}]',
  "bug: PR13 writeSpec removes cross-team copies": '[{"id":"a","ext":"md","folder":"orders"}]',
  "bug: PR13 aliased test import is not a real call": '["check"]',
  "bug: PR16 spike guard is compared": '["\\"tester_fail\\", "]',
  "bug: PR16 spike retry bound is compared": "[4]",
  "bug: PR16 mutated tree exits 1": '["\\"tester_fail\\", "]',
  "bug: R099 rename still counts as a test": '[{"name":"a","kind":"comment"}]',
  "bug: aliased test import should count": '["check"]',
  "bug: issue 8 computed constructor": '["const k = \\"constructor\\";\\nf[k];\\n"]',
  "bug: PR15 spend never decreases": '[{"cap":1,"tokens":1}]',
};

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

for (const bug of bugCases) {
  test(bug.name, () => {
    assert.equal(bug.run(), counterexamples[bug.name]);
  });
}

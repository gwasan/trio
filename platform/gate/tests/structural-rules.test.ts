import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { ablationReport, formatAblation } from "../src/ablate-rules.ts";
import { dynamicBypassProblems, failingTeamFiles } from "../src/check-dynamic.ts";
import { repoRoot } from "../src/repo-root.ts";
import { STRUCTURAL_RULES, teamSourceFindings } from "../src/team-source.ts";

const root = repoRoot(import.meta.url);
const mutations = join(root, "platform/gate/fixtures/mutations");

function readText(path: string): string {
  return readFileSync(path, "utf8");
}

function filesUnder(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...filesUnder(path));
    else if (entry.isFile()) found.push(path);
  }
  return found;
}

test("the real team tree has no structural finding", () => {
  assert.deepEqual(dynamicBypassProblems(root), []);
});

test("a rename, whitespace, and a comment still name the timer and the module", () => {
  const problems = dynamicBypassProblems(mutations).join("\n");
  assert.match(problems, /timer-import\.ts uses setTimeout/);
  assert.match(problems, /node:timers/);
  assert.match(problems, /alias-io\.ts uses spawn/);
  assert.match(problems, /node:child_process/);
});

test("a local named process is not a keyword ban", () => {
  const problems = dynamicBypassProblems(mutations).join("\n");
  assert.doesNotMatch(problems, /safe-local\.ts/);
});

test("a folded constructor key is rejected and an ordinary index is not", () => {
  const problems = dynamicBypassProblems(mutations).join("\n");
  assert.match(problems, /constructor-computed\.ts uses constructor/);
  assert.match(problems, /computed-element\.ts uses a computed element access/);
  assert.doesNotMatch(problems, /index-access\.ts/);
  assert.doesNotMatch(problems, /class-constructor\.ts/);
  const word = "constructor";
  const lines = ["declare const obj: { [key: string]: unknown };"];
  for (let split = 1; split < word.length; split += 1) {
    const name = `key${split}`;
    lines.push(
      `const ${name} = ${JSON.stringify(word.slice(0, split))} + ${JSON.stringify(word.slice(split))};`,
    );
    lines.push(`export const built${split} = obj[${name}];`);
  }
  const names = teamSourceFindings(`${lines.join("\n")}\n`, "apps/payments/api/src/folded.ts", []);
  assert.ok(names.includes("constructor"));
  assert.equal(names.includes("a computed element access"), false);
});

test("each structural rule uniquely fails one mutation file", () => {
  const report = ablationReport(root);
  for (const rule of STRUCTURAL_RULES) {
    const row = report.find((entry) => entry.rule === rule);
    assert.ok(row, rule);
    assert.equal(row.candidate, false, rule);
    assert.equal(row.catches, 1, rule);
  }
  assert.match(formatAblation(report), /candidate for deletion: none/);
});

test("disabling the timer rule drops only the timer-only fixture", () => {
  const all = failingTeamFiles(mutations);
  const without = new Set(failingTeamFiles(mutations, undefined, ["timers"]));
  assert.deepEqual(
    all.filter((file) => !without.has(file)),
    ["apps/payments/api/src/timer-alias.ts"],
  );
});

test("ablation reads fixtures and does not edit them", () => {
  const before = filesUnder(mutations).map((path) => [path, statSync(path).mtimeMs, readText(path)] as const);
  ablationReport(root);
  for (const [path, mtime, text] of before) {
    assert.equal(statSync(path).mtimeMs, mtime);
    assert.equal(readText(path), text);
  }
});

test("every former dynamic-bypass fixture is still rejected", () => {
  const legacy = join(root, "platform/gate/fixtures/dynamic-bypass");
  const problems = dynamicBypassProblems(legacy).join("\n");
  const allowed = new Set(["apps/payments/api/src/class-constructor.ts", "apps/payments/api/src/index-access.ts"]);
  for (const file of filesUnder(legacy)) {
    const rel = file.slice(legacy.length + 1).replaceAll("\\", "/");
    if (allowed.has(rel)) {
      assert.doesNotMatch(problems, new RegExp(rel.replaceAll(".", "\\.")), rel);
      continue;
    }
    assert.match(problems, new RegExp(rel.replaceAll(".", "\\.")), rel);
  }
  for (const expected of [
    /getBuiltinModule/,
    /import\.meta\.resolve/,
    /computed import/,
    /concat\.ts/,
    /template\.ts/,
    /plain\.ts/,
    /dynamic import/,
    /bracket\.ts/,
    /destructure\.ts/,
    /meta-bracket\.ts/,
    /meta\[|meta\.resolve/,
    /eval-import\.ts/,
    /\beval\b/,
    /new-function\.ts/,
    /Function\(/,
    /reflect-get\.ts uses Reflect/,
    /get-own-property-descriptor\.ts uses getOwnPropertyDescriptor/,
    /get-own-property-descriptors\.ts uses getOwnPropertyDescriptors/,
    /get-prototype-of\.ts uses getPrototypeOf/,
    /jsx-import\.tsx uses node:vm/,
    /bypass\.mts/,
    /bypass\.mjs/,
    /apps\/payments\/api\/fixtures\/hidden\.ts/,
    /config\/teams\/payments\/leak\.ts/,
    /createRequire/,
    /escape-eval\.ts/,
    /escape-builtin\.ts/,
    /import-node-vm\.ts/,
    /import-vm\.ts/,
    /import-node-worker\.ts/,
    /import-worker\.ts/,
    /import-node-child\.ts/,
    /require-child\.cjs/,
    /node:vm/,
    /worker_threads/,
    /child_process/,
    /team folders/,
    /not platform/,
    /require-concat\.ts/,
    /computed require/,
    /plain-require\.cjs/,
    /plain-node-fs\.cjs/,
    /import-node-process\.ts uses node:process/,
    /import-process-named\.ts uses process/,
    /import-node-process-ns\.ts uses node:process/,
    /export-node-process\.ts uses node:process/,
    /import-call-node-process\.ts uses node:process/,
    /require-process\.cjs uses node:process/,
    /escape-team\.ts uses \.\.\/\.\.\/orders\/src\/index\.ts/,
    /module-require\.cjs uses require/,
    /module-require\.cjs uses node:process/,
    /module-require-child\.cjs uses node:child_process/,
    /module-bracket-require\.cjs uses require/,
    /alias-require\.cjs uses require/,
    /destructure-require\.cjs uses require/,
    /require-main\.cjs uses require/,
    /function-constructor\.cjs uses constructor/,
    /element-constructor\.cjs uses constructor/,
    /computed-element\.cjs uses require/,
    /computed-element\.cjs uses module\.require/,
    /computed-element\.cjs uses node:process/,
    /extension\.cjs uses a \.cjs file/,
    /import-node-fs-promises\.ts uses node:fs\/promises/,
    /import-playwright-internal\.ts uses @playwright\/test\/lib\/internal/,
    /cast-binding\.ts uses process\.binding/,
    /cast-main\.ts uses process\.mainModule/,
    /cast-dlopen\.ts uses process\.dlopen/,
    /cast-global-require\.ts uses globalThis\.require/,
    /cast-non-null\.ts uses process\.binding/,
    /cast-module\.ts uses module\.constructor/,
    /env-process\.ts uses process/,
    /escape-process\.ts uses process/,
    /ident-global\.ts uses global/,
    /process-binding\.ts/,
    /process-dlopen\.ts/,
    /process-main\.ts/,
    /module-constructor\.ts/,
    /global-require\.ts/,
    /process\.binding/,
    /process\.dlopen/,
    /process\.mainModule/,
    /module\.constructor/,
    /globalThis\.require/,
    /Fix:/,
  ]) {
    assert.match(problems, expected, String(expected));
  }
  assert.doesNotMatch(problems, /class-constructor\.ts/);
  assert.doesNotMatch(problems, /index-access\.ts/);
  const list = readText(join(root, "config/allowed-imports.txt"));
  assert.match(list, /^node:fs$/m);
  assert.match(list, /^fs$/m);
  assert.match(list, /^node:assert$/m);
  assert.match(list, /^node:test$/m);
  assert.match(list, /^@playwright\/test$/m);
  assert.match(list, /^@trio\/payments-api$/m);
  assert.doesNotMatch(list, /^(?:node:)?process$/m);
  assert.doesNotMatch(list, /^node:vm$/m);
  assert.doesNotMatch(list, /^node:child_process$/m);
  assert.doesNotMatch(list, /^node:worker_threads$/m);
});

test("the ablation workflow is manual or weekly and only reports", () => {
  const text = readText(join(root, ".github/workflows/ablate-rules.yml"));
  assert.match(text, /workflow_dispatch:/);
  assert.match(text, /cron: ["']0 16 \* \* 1["']/);
  assert.match(text, /ablate-rules\.ts/);
  assert.doesNotMatch(text, /git commit|git push|pull_request:/);
});

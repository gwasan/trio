import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";

import { dynamicBypassProblems } from "../src/check-dynamic.ts";
import { gateSteps } from "../../../packages/cli/src/gate-steps.ts";
import { gateStatus } from "../src/fail-on-skip-reporter.ts";
import { playwrightRetryProblems, runPlaywright } from "../src/run-playwright.ts";
import { configuredRetryProblems, runNodeTests, unrunTestProblems } from "../src/run-tests.ts";
import { repoRoot } from "../src/repo-root.ts";
import { createTempDir, deleteTempDir, deleteTrackedTempDirs } from "../src/temp-dir.ts";

after(() => {
  deleteTrackedTempDirs();
});

const root = repoRoot(import.meta.url);
const nodeFixtures = join(root, "platform/gate/fixtures/node-tests");

function readPlaywrightConfig(ci: boolean): { retries: number; forbidOnly: boolean; reporter: unknown } {
  const env = { ...process.env };
  if (ci) env.CI = "true";
  else delete env.CI;
  const href = pathToFileURL(join(root, "playwright.config.ts")).href;
  const result = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--input-type=module",
      "--eval",
      `const mod = await import(${JSON.stringify(href)});
       const config = mod.default;
       console.log(JSON.stringify({ retries: config.retries, forbidOnly: config.forbidOnly, reporter: config.reporter ?? null }));`,
    ],
    { cwd: root, encoding: "utf8", env },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return JSON.parse(result.stdout) as { retries: number; forbidOnly: boolean; reporter: unknown };
}

test("a skipped node test fails the gate", () => {
  const result = runNodeTests([join(nodeFixtures, "skipped/skipped.test.ts")]);
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /Fix:/);
  assert.match(result.output, /skipped/i);
});

test("a skipped node suite fails the gate", () => {
  const result = runNodeTests([join(nodeFixtures, "suite-skipped/suite.test.ts")]);
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /Fix:/);
  assert.match(result.output, /skipped/i);
});

test("test.only fails the gate even when it is the only test", () => {
  const result = runNodeTests([join(nodeFixtures, "only/only.test.ts")]);
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /Fix:/);
  assert.match(result.output, /only/i);
});

test("the test script uses the gate runner", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    scripts: { test: string; boundaries: string; "test:smoke": string };
  };
  assert.match(pkg.scripts.test, /run-tests\.ts/);
  assert.match(pkg.scripts.boundaries, /check-dynamic\.ts/);
  assert.match(pkg.scripts["test:smoke"], /run-playwright\.ts/);
});

test("test files are discovered without a hand-edited manifest", () => {
  assert.equal(existsSync(join(root, "platform/gate/test-manifest.txt")), false);
  assert.deepEqual(unrunTestProblems(root), []);
});

test("the gate runs the runtime spike tests on Node 22", () => {
  const caller = readFileSync(join(root, ".github/workflows/gate.yml"), "utf8");
  const workflow = readFileSync(join(root, ".github/workflows/gate-reusable.yml"), "utf8");
  assert.match(caller, /node-version:\s*22/);
  assert.match(caller, /run: pnpm gate/);
  assert.match(caller, /uses: \.\/\.github\/workflows\/gate-reusable\.yml/);
  assert.doesNotMatch(caller, /actions:\s*write/);
  assert.doesNotMatch(workflow, /actions:\s*write/);
  const commands = gateSteps.map((step) => [step.command, ...step.args].join(" ")).join("\n");
  assert.match(commands, /platform\/gate\/src\/check-dynamic\.ts/);
  assert.ok(commands.indexOf("check-dynamic.ts") < commands.indexOf("typecheck"));
  assert.match(commands, /pnpm test:timers/);
  assert.match(commands, /pnpm test:spike/);
  assert.match(commands, /check-work-item\.ts --tlc/);
  assert.match(commands, /pnpm evidence/);
  assert.match(commands, /pnpm acceptance/);
  assert.match(commands, /pnpm evidence:named/);
  assert.match(commands, /pnpm secrets/);
  assert.match(commands, /pnpm config:check/);
  assert.ok(commands.indexOf("pnpm evidence\n") < commands.indexOf("pnpm acceptance"));
  assert.ok(commands.indexOf("pnpm acceptance") < commands.indexOf("pnpm evidence:named"));
  assert.ok(commands.indexOf("pnpm evidence:named") < commands.indexOf("pnpm secrets"));
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    scripts: { gate: string; "test:spike"?: string; "test:timers"?: string };
  };
  assert.match(pkg.scripts.gate, /packages\/cli\/src\/check\.ts/);
  const spike = JSON.parse(readFileSync(join(root, "spikes/runtime/package.json"), "utf8")) as {
    scripts: { timers: string; test: string };
  };
  assert.match(pkg.scripts["test:spike"] ?? "", /spikes\/runtime/);
  assert.match(pkg.scripts["test:timers"] ?? "", /spikes\/runtime/);
  assert.match(spike.scripts.test, /spikes\/runtime|npm test|run-tests/);
  assert.match(
    spike.scripts.timers,
    /check-timers-cli\.js && node --test --test-timeout=20000 --test-force-exit dist\/tests\/timers\.test\.js/,
  );
});

test("playwright does not retry in CI", () => {
  const config = readPlaywrightConfig(true);
  assert.equal(config.retries, 0);
  assert.equal(config.forbidOnly, true);
  const reporter = JSON.stringify(config.reporter);
  assert.match(reporter, /fail-on-skip-reporter/);
  assert.match(reporter, /json/);
});

test("playwright forbids test.only when CI is unset", () => {
  const config = readPlaywrightConfig(false);
  assert.equal(config.forbidOnly, true);
  assert.equal(config.retries, 0);
});

test("playwright fails a skipped test", () => {
  assert.equal(gateStatus(1, "passed"), "failed");
  const result = spawnSync(
    "pnpm",
    ["exec", "playwright", "test", "-c", join(root, "platform/gate/fixtures/playwright/skipped/playwright.config.ts")],
    { cwd: root, encoding: "utf8" },
  );
  const output = `${result.stdout}\n${result.stderr}`;
  assert.notEqual(result.status, 0, output);
  assert.match(output, /Fix:/);
  assert.match(output, /skipped/i);
});

test("a todo test fails the gate", () => {
  const result = runNodeTests([join(nodeFixtures, "todo/todo.test.ts")]);
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /Fix:/);
  assert.match(result.output, /todo/i);
});

test("playwright fails a skip or fixme inside the test body", () => {
  const result = spawnSync(
    "pnpm",
    ["exec", "playwright", "test", "-c", join(root, "platform/gate/fixtures/playwright/body-skip/playwright.config.ts")],
    { cwd: root, encoding: "utf8" },
  );
  const output = `${result.stdout}\n${result.stderr}`;
  assert.notEqual(result.status, 0, output);
  assert.match(output, /Fix:/);
  assert.match(output, /2 Playwright/);
});

test("describe.configure cannot raise retries", () => {
  const file = join(nodeFixtures, "retries/retries.test.ts");
  const problems = configuredRetryProblems(readFileSync(file, "utf8"), file);
  assert.match(problems.join("\n"), /Fix:/);
  assert.match(problems.join("\n"), /retries/);
});

test("a test file outside the allowed folders is rejected", () => {
  const dir = createTempDir("trio-stray-test-");
  try {
    mkdirSync(join(dir, "notes"), { recursive: true });
    writeFileSync(join(dir, "notes/stray.test.ts"), "import { test } from 'node:test';\ntest('x', () => {});\n");
    const problems = unrunTestProblems(dir).join("\n");
    assert.match(problems, /Fix:/);
    assert.match(problems, /notes\/stray\.test\.ts/);
    assert.match(problems, /outside the allowed test folders/);
  } finally {
    deleteTempDir(dir);
  }
});

test("a test file in an allowed folder that the run misses is rejected", () => {
  const dir = createTempDir("trio-unlisted-test-");
  try {
    mkdirSync(join(dir, "platform/extra/tests"), { recursive: true });
    writeFileSync(join(dir, "platform/extra/tests/orphan.spec.ts"), "test('x', () => {});\n");
    const problems = unrunTestProblems(dir).join("\n");
    assert.match(problems, /Fix:/);
    assert.match(problems, /platform\/extra\/tests\/orphan\.spec\.ts/);
    assert.match(problems, /never run/);
  } finally {
    deleteTempDir(dir);
  }
});

test("getBuiltinModule, a computed import, and import.meta.resolve are rejected in a team folder", () => {
  const problems = dynamicBypassProblems(join(root, "platform/gate/fixtures/dynamic-bypass")).join("\n");
  assert.match(problems, /getBuiltinModule/);
  assert.match(problems, /import\.meta\.resolve/);
  assert.match(problems, /computed import/);
  assert.match(problems, /Fix:/);
});

const dynamicRoot = join(root, "platform/gate/fixtures/dynamic-bypass");

function dynamicText(): string {
  return dynamicBypassProblems(dynamicRoot).join("\n");
}

test("a concatenated import() is rejected", () => {
  const problems = dynamicText();
  assert.match(problems, /concat\.ts/);
  assert.match(problems, /computed import/);
  assert.match(problems, /Fix:/);
});

test("a template import() is rejected", () => {
  const problems = dynamicText();
  assert.match(problems, /template\.ts/);
  assert.match(problems, /computed import/);
});

test("a plain string import() is rejected", () => {
  const problems = dynamicText();
  assert.match(problems, /plain\.ts/);
  assert.match(problems, /dynamic import/);
});

test("process bracket getBuiltinModule is rejected", () => {
  const problems = dynamicText();
  assert.match(problems, /bracket\.ts/);
  assert.match(problems, /getBuiltinModule/);
});

test("destructured getBuiltinModule is rejected", () => {
  const problems = dynamicText();
  assert.match(problems, /destructure\.ts/);
  assert.match(problems, /getBuiltinModule/);
});

test("import.meta bracket resolve is rejected", () => {
  const problems = dynamicText();
  assert.match(problems, /meta-bracket\.ts/);
  assert.match(problems, /meta\[|meta\.resolve/);
});

test("eval of an import is rejected", () => {
  const problems = dynamicText();
  assert.match(problems, /eval-import\.ts/);
  assert.match(problems, /\beval\b/);
});

test("new Function is rejected", () => {
  const problems = dynamicText();
  assert.match(problems, /new-function\.ts/);
  assert.match(problems, /Function\(/);
});

test("Reflect and property descriptors are rejected in a team folder", () => {
  const problems = dynamicText();
  assert.match(problems, /reflect-get\.ts uses Reflect/);
  assert.match(problems, /get-own-property-descriptor\.ts uses getOwnPropertyDescriptor/);
  assert.match(problems, /get-own-property-descriptors\.ts uses getOwnPropertyDescriptors/);
  assert.match(problems, /get-prototype-of\.ts uses getPrototypeOf/);
});

test("a JSX file reports its forbidden import", () => {
  const problems = dynamicText();
  assert.match(problems, /jsx-import\.tsx uses node:vm/);
  const commands = gateSteps.map((step) => [step.command, ...step.args].join(" ")).join("\n");
  const importAt = commands.indexOf("check-dynamic.ts");
  const typecheckAt = commands.indexOf("typecheck");
  assert.ok(importAt !== -1 && typecheckAt !== -1 && importAt < typecheckAt, commands);
  const checkSource = readFileSync(join(root, "packages/cli/src/check.ts"), "utf8");
  assert.match(checkSource, /for \(const step of gateSteps\)/);
});

test("an mts file in a team folder is scanned", () => {
  assert.match(dynamicText(), /bypass\.mts/);
});

test("an mjs file in a team folder is scanned", () => {
  assert.match(dynamicText(), /bypass\.mjs/);
});

test("a fixtures folder under a team is scanned", () => {
  const problems = dynamicText();
  assert.match(problems, /payments\/fixtures\/hidden\.ts/);
  assert.match(problems, /getBuiltinModule/);
});

test("config/teams is scanned for the same tokens", () => {
  const problems = dynamicText();
  assert.match(problems, /config\/teams\/payments\/leak\.ts/);
  assert.match(problems, /createRequire/);
});

test("the gate fixture folder is not a team folder", () => {
  assert.deepEqual(dynamicBypassProblems(root), []);
});

test("a unicode escape does not hide eval or getBuiltinModule", () => {
  const problems = dynamicText();
  assert.match(problems, /escape-eval\.ts/);
  assert.match(problems, /\beval\b/);
  assert.match(problems, /escape-builtin\.ts/);
  assert.match(problems, /getBuiltinModule/);
});

test("vm, worker_threads, and child_process are rejected in a team folder", () => {
  const problems = dynamicText();
  for (const file of [
    "import-node-vm.ts",
    "import-vm.ts",
    "import-node-worker.ts",
    "import-worker.ts",
    "import-node-child.ts",
    "require-child.cjs",
  ]) {
    assert.match(problems, new RegExp(file.replace(".", "\\.")));
  }
  assert.match(problems, /node:vm/);
  assert.match(problems, /worker_threads/);
  assert.match(problems, /child_process/);
});

test("the dynamic ban says it applies to team folders only", () => {
  const problems = dynamicText();
  assert.match(problems, /team folders/);
  assert.match(problems, /not platform/);
});

test("a computed require is rejected", () => {
  const problems = dynamicText();
  assert.match(problems, /require-concat\.ts/);
  assert.match(problems, /computed require/);
  assert.match(problems, /Fix:/);
});

test("a plain string require is rejected", () => {
  assert.match(dynamicText(), /plain-require\.cjs/);
});

test("a plain node:fs require is rejected", () => {
  assert.match(dynamicText(), /plain-node-fs\.cjs/);
});

test("node:process is rejected in every import form", () => {
  const problems = dynamicText();
  for (const file of [
    "import-node-process.ts",
    "import-process-named.ts",
    "import-node-process-ns.ts",
    "export-node-process.ts",
    "import-call-node-process.ts",
    "require-process.cjs",
  ]) {
    assert.match(problems, new RegExp(file.replaceAll(".", "\\.")));
  }
  assert.match(problems, /import-node-process\.ts uses node:process/);
  assert.match(problems, /import-process-named\.ts uses process/);
  assert.match(problems, /import-node-process-ns\.ts uses node:process/);
  assert.match(problems, /export-node-process\.ts uses node:process/);
  assert.match(problems, /import-call-node-process\.ts uses node:process/);
  assert.match(problems, /require-process\.cjs uses node:process/);
  assert.match(problems, /escape-team\.ts uses \.\.\/\.\.\/orders\/src\/index\.ts/);
  assert.match(problems, /Fix:/);
  const list = readFileSync(join(root, "config/allowed-imports.txt"), "utf8");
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

test("a team folder cannot express require, constructor, or a non-ts file", () => {
  const problems = dynamicText();
  for (const file of [
    "module-require.cjs",
    "module-require-child.cjs",
    "module-bracket-require.cjs",
    "alias-require.cjs",
    "destructure-require.cjs",
    "require-main.cjs",
    "function-constructor.cjs",
    "element-constructor.cjs",
    "computed-element.cjs",
    "extension.cjs",
    "import-node-fs-promises.ts",
    "import-playwright-internal.ts",
  ]) {
    assert.match(problems, new RegExp(file.replaceAll(".", "\\.")));
  }
  assert.match(problems, /module-require\.cjs uses require/);
  assert.match(problems, /module-require\.cjs uses node:process/);
  assert.match(problems, /module-require-child\.cjs uses node:child_process/);
  assert.match(problems, /module-bracket-require\.cjs uses require/);
  assert.match(problems, /alias-require\.cjs uses require/);
  assert.match(problems, /destructure-require\.cjs uses require/);
  assert.match(problems, /require-main\.cjs uses require/);
  assert.match(problems, /function-constructor\.cjs uses constructor/);
  assert.match(problems, /element-constructor\.cjs uses constructor/);
  assert.match(problems, /computed-element\.cjs uses a computed element access/);
  assert.match(problems, /extension\.cjs uses a \.cjs file/);
  assert.match(problems, /import-node-fs-promises\.ts uses node:fs\/promises/);
  assert.match(problems, /import-playwright-internal\.ts uses @playwright\/test\/lib\/internal/);
  assert.doesNotMatch(problems, /class-constructor\.ts/);
  assert.doesNotMatch(problems, /index-access\.ts/);
  assert.match(problems, /Fix:/);
  assert.match(problems, /team folders/);
  assert.match(problems, /not platform/);
});

test("a type assertion does not hide process, globalThis, or module.constructor", () => {
  const problems = dynamicText();
  for (const file of [
    "cast-binding.ts",
    "cast-main.ts",
    "cast-dlopen.ts",
    "cast-global-require.ts",
    "cast-non-null.ts",
    "cast-module.ts",
  ]) {
    assert.match(problems, new RegExp(file.replace(".", "\\.")));
  }
  assert.match(problems, /cast-binding\.ts uses process\.binding/);
  assert.match(problems, /cast-main\.ts uses process\.mainModule/);
  assert.match(problems, /cast-dlopen\.ts uses process\.dlopen/);
  assert.match(problems, /cast-global-require\.ts uses globalThis\.require/);
  assert.match(problems, /cast-non-null\.ts uses process\.binding/);
  assert.match(problems, /cast-module\.ts uses module\.constructor/);
  assert.match(problems, /env-process\.ts uses process/);
  assert.match(problems, /escape-process\.ts uses process/);
  assert.match(problems, /ident-global\.ts uses global/);
  assert.match(problems, /Fix:/);
});

test("process binding, dlopen, mainModule, module.constructor, and globalThis.require are rejected", () => {
  const problems = dynamicText();
  for (const file of [
    "process-binding.ts",
    "process-dlopen.ts",
    "process-main.ts",
    "module-constructor.ts",
    "global-require.ts",
  ]) {
    assert.match(problems, new RegExp(file.replace(".", "\\.")));
  }
  assert.match(problems, /process\.binding/);
  assert.match(problems, /process\.dlopen/);
  assert.match(problems, /process\.mainModule/);
  assert.match(problems, /module\.constructor/);
  assert.match(problems, /globalThis\.require/);
});

test("describe.configure retries of 0 is allowed", () => {
  const file = join(nodeFixtures, "retries/zero.test.ts");
  assert.deepEqual(configuredRetryProblems(readFileSync(file, "utf8"), file), []);
});

test("a quoted retries key above 0 is rejected", () => {
  const file = join(nodeFixtures, "retries/quoted.test.ts");
  const problems = configuredRetryProblems(readFileSync(file, "utf8"), file).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /retries/);
});

test("a project retries setting above 0 is rejected", () => {
  const file = join(root, "platform/gate/fixtures/playwright/project-retries/playwright.config.ts");
  const problems = configuredRetryProblems(readFileSync(file, "utf8"), file).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /retries/);
});

test("a computed retries key is rejected", () => {
  const file = join(nodeFixtures, "retries/computed.test.ts");
  const problems = configuredRetryProblems(readFileSync(file, "utf8"), file).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /retries/);
});

test("an options variable passed to configure is rejected", () => {
  const file = join(nodeFixtures, "retries/options.test.ts");
  const problems = configuredRetryProblems(readFileSync(file, "utf8"), file).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /retries/);
});

test("configure reached through bracket access is rejected", () => {
  const file = join(nodeFixtures, "retries/bracket-configure.test.ts");
  const problems = configuredRetryProblems(readFileSync(file, "utf8"), file).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /retries/);
});

test("a shorthand retries property is rejected", () => {
  const file = join(nodeFixtures, "retries/shorthand.test.ts");
  const problems = configuredRetryProblems(readFileSync(file, "utf8"), file).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /retries/);
});

test("a playwright report with retries above 0 fails", () => {
  const project = playwrightRetryProblems({
    config: { projects: [{ name: "chromium", retries: 1 }] },
    suites: [],
  }).join("\n");
  assert.match(project, /Fix:/);
  assert.match(project, /retries/);
  const result = playwrightRetryProblems({
    config: { projects: [{ name: "chromium", retries: 0 }] },
    suites: [
      {
        specs: [{ file: "screens/payments/tests/payments.spec.ts", tests: [{ results: [{ retry: 1 }] }] }],
        suites: [],
      },
    ],
  }).join("\n");
  assert.match(result, /Fix:/);
  assert.match(result, /retry/);
  assert.deepEqual(
    playwrightRetryProblems({
      config: { projects: [{ name: "chromium", retries: 0 }] },
      suites: [{ specs: [{ file: "ok.spec.ts", tests: [{ results: [{ retry: 0 }] }] }], suites: [] }],
    }),
    [],
  );
});

test("a spread, a computed key, and an alias cannot turn retries on", () => {
  const result = runPlaywright([
    "-c",
    join(root, "platform/gate/fixtures/playwright/runtime-retries/playwright.config.ts"),
  ]);
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /Fix:/);
  assert.match(result.output, /retry/i);
  assert.match(result.output, /spread\.spec\.ts/);
  assert.match(result.output, /computed-key\.spec\.ts/);
  assert.match(result.output, /alias\.spec\.ts/);
});

test("a deploy test the check script does not name is rejected", () => {
  const dir = createTempDir("trio-deploy-test-");
  try {
    mkdirSync(join(dir, "deploy/aws"), { recursive: true });
    writeFileSync(join(dir, "deploy/aws/check.sh"), "node --test ./listed.test.mjs\n");
    writeFileSync(join(dir, "deploy/aws/listed.test.mjs"), "import test from 'node:test';\ntest('ok', () => {});\n");
    writeFileSync(join(dir, "deploy/aws/extra.test.mjs"), "import test from 'node:test';\ntest('ok', () => {});\n");
    const problems = unrunTestProblems(dir).join("\n");
    assert.match(problems, /Fix:/);
    assert.match(problems, /deploy\/aws\/extra\.test\.mjs/);
    assert.match(problems, /never run/);
    assert.doesNotMatch(problems, /listed\.test\.mjs/);
  } finally {
    deleteTempDir(dir);
  }
});

test("a nested test file is part of the run without a manifest", () => {
  const dir = createTempDir("trio-nested-");
  try {
    const rel = "apis/payments/tests/nested/more.test.ts";
    mkdirSync(join(dir, "apis/payments/tests/nested"), { recursive: true });
    writeFileSync(join(dir, rel), "import { test } from 'node:test';\ntest('ok', () => {});\n");
    assert.deepEqual(unrunTestProblems(dir), []);
  } finally {
    deleteTempDir(dir);
  }
});

test("a spec the playwright run does not include is rejected", () => {
  const dir = createTempDir("trio-spec-");
  try {
    mkdirSync(join(dir, "apis/payments/tests"), { recursive: true });
    mkdirSync(join(dir, "screens/payments/tests/nested"), { recursive: true });
    mkdirSync(join(dir, "screens/payments/tests"), { recursive: true });
    writeFileSync(join(dir, "apis/payments/tests/flow.spec.ts"), "test('nope', () => {});\n");
    writeFileSync(join(dir, "screens/payments/tests/nested/extra.spec.ts"), "test('nope', () => {});\n");
    writeFileSync(join(dir, "screens/payments/tests/payments.spec.ts"), "test('seen', () => {});\n");
    writeFileSync(
      join(dir, "playwright.config.ts"),
      'export default { testDir: "./screens/payments/tests", testMatch: "*.spec.ts", retries: 0 };\n',
    );
    const problems = unrunTestProblems(dir).join("\n");
    assert.match(problems, /Fix:/);
    assert.match(problems, /apis\/payments\/tests\/flow\.spec\.ts/);
    assert.match(problems, /screens\/payments\/tests\/nested\/extra\.spec\.ts/);
    assert.doesNotMatch(problems, /payments\.spec\.ts/);
  } finally {
    deleteTempDir(dir);
  }
});

test("the real playwright spec is part of the run", () => {
  assert.deepEqual(unrunTestProblems(root), []);
});

test("deleting or gutting one test is a code-owner review", () => {
  const spec = readFileSync(join(root, "specs/platform/2026-12-16-prototype-design.md"), "utf8");
  assert.match(
    spec,
    /Deleting or gutting an individual test is caught by required code-owner review, not by the gate\./,
  );
  assert.match(
    spec,
    /The dynamic-load ban applies to team folders only \(apis\/, screens\/, and config\/teams\/\), not to platform\/\./,
  );
  assert.match(
    spec,
    /Code owner protection holds today only because CODEOWNERS gives @gwasan every path and admins can bypass branch protection\./,
  );
  assert.match(
    spec,
    /Team folders may import a relative path only when it stays inside that team's own folder, or a package named in config\/allowed-imports\.txt\. Any node: builtin or other package that is not on that list is rejected\./,
  );
  assert.match(
    spec,
    /Allow-list matching is exact: a listed package does not allow a deeper path, so node:fs\/promises and @playwright\/test\/lib\/internal are rejected unless that exact path is listed\./,
  );
  assert.match(
    spec,
    /Team folders accept only \.ts and \.tsx source\. Data files may use \.json or \.yaml\. Any other extension is rejected\./,
  );
  assert.match(
    spec,
    /The only way to bring code into a team folder is a static import or export from declaration with a string literal\. require, module, exports, process, globalThis, global, Function, and eval are rejected\. Property or element access named constructor is rejected\. An element access key must be a string or number literal, and a string key is checked against that ban\./,
  );
});

test("the test runner main rejects a raised retry and does not need a manifest", () => {
  const dir = createTempDir("trio-main-");
  try {
    mkdirSync(join(dir, "platform/gate/src"), { recursive: true });
    for (const file of ["run-tests.ts", "is-main.ts", "repo-root.ts", "pr-diff.ts", "select-tests.ts"]) {
      copyFileSync(join(root, "platform/gate/src", file), join(dir, "platform/gate/src", file));
    }
    writeFileSync(join(dir, "pnpm-workspace.yaml"), "packages: []\n");
    symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");
    mkdirSync(join(dir, "apis/payments/tests/nested"), { recursive: true });
    writeFileSync(
      join(dir, "apis/payments/tests/nested/more.test.ts"),
      "import { test } from 'node:test';\ntest('ok', () => {});\n",
    );
    writeFileSync(
      join(dir, "playwright.config.ts"),
      'export default { retries: 0, projects: [{ name: "chromium", "retries": 1 }] };\n',
    );
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "platform/gate/src/run-tests.ts"],
      { cwd: dir, encoding: "utf8" },
    );
    const output = `${result.stdout}\n${result.stderr}`;
    assert.notEqual(result.status, 0, output);
    assert.match(output, /Fix:/);
    assert.match(output, /retries/);
    assert.doesNotMatch(output, /test-manifest/);
    assert.doesNotMatch(output, /ENOENT/);
  } finally {
    deleteTempDir(dir);
  }
});

test("the test runner main rejects a spec it does not run", () => {
  const dir = createTempDir("trio-unrun-");
  try {
    mkdirSync(join(dir, "platform/gate/src"), { recursive: true });
    for (const file of ["run-tests.ts", "is-main.ts", "repo-root.ts", "pr-diff.ts", "select-tests.ts"]) {
      copyFileSync(join(root, "platform/gate/src", file), join(dir, "platform/gate/src", file));
    }
    writeFileSync(join(dir, "pnpm-workspace.yaml"), "packages: []\n");
    symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");
    mkdirSync(join(dir, "apis/payments/tests"), { recursive: true });
    const testFile = "apis/payments/tests/ok.test.ts";
    writeFileSync(join(dir, testFile), "import { test } from 'node:test';\ntest('ok', () => {});\n");
    writeFileSync(join(dir, "playwright.config.ts"), "export default { retries: 0 };\n");
    writeFileSync(join(dir, "apis/payments/tests/flow.spec.ts"), "test('nope', () => {});\n");
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "platform/gate/src/run-tests.ts"],
      { cwd: dir, encoding: "utf8" },
    );
    const output = `${result.stdout}\n${result.stderr}`;
    assert.notEqual(result.status, 0, output);
    assert.match(output, /Fix:/);
    assert.match(output, /apis\/payments\/tests\/flow\.spec\.ts/);
  } finally {
    deleteTempDir(dir);
  }
});

test("trio temp directories are removed", () => {
  const schedule = createTempDir("trio-schedule-");
  const timers = createTempDir("trio-timers-");
  assert.equal(existsSync(schedule), true);
  assert.equal(existsSync(timers), true);
  deleteTempDir(schedule);
  deleteTempDir(timers);
  assert.equal(existsSync(schedule), false);
  assert.equal(existsSync(timers), false);
});

test("gate code creates temp directories only through the helper", () => {
  const token = "mkdtemp" + "Sync(";
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "fixtures") continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        walk(path);
        continue;
      }
      if (name.endsWith(".ts")) files.push(path);
    }
  };
  walk(join(root, "platform/gate"));
  const offenders = files.filter((file) => {
    if (file.endsWith(`${join("src", "temp-dir.ts")}`)) return false;
    return readFileSync(file, "utf8").includes(token);
  });
  assert.deepEqual(offenders, []);
});

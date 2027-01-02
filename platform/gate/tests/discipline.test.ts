import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";

import { gateSteps } from "../../../packages/cli/src/gate-steps.ts";
import { gateStatus } from "../src/fail-on-skip-reporter.ts";
import { playwrightRetryProblems, runPlaywright } from "../src/run-playwright.ts";
import { gateTestFiles, configuredRetryProblems, runNodeTests, runNodeTestsLive, unrunTestProblems } from "../src/run-tests.ts";
import { selectNodeTests } from "../src/select-tests.ts";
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
  const property = "platform/gate/tests/exit-early.property.test.ts";
  const discovered = gateTestFiles(root);
  assert.ok(discovered.includes(property));
  assert.ok(selectNodeTests(discovered, ["platform/gate/src/run-tests.ts"]).includes(property));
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

test("a failed test is named in the runner summary", () => {
  const result = runNodeTests([join(nodeFixtures, "fails/fails.test.ts")]);
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /gate-test fail the assertion fails/);
  assert.match(result.output, /gate-test runner status=1 signal=none/);
  assert.match(result.output, /not ok .+ the assertion fails/);
});

test("a test that exits is still named", () => {
  const result = runNodeTests([join(nodeFixtures, "exits/exits.test.ts")]);
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /gate-test fail the process exits/);
  assert.match(result.output, /gate-test fail .+exits\.test\.ts/);
  assert.match(result.output, /gate-test runner status=\S+ signal=\S+/);
});

test("process.exit(0) fails the tests that never reported", () => {
  const result = runNodeTests([join(nodeFixtures, "exit0/exit0.test.ts")]);
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /gate-test fail qa exits zero early/);
  assert.match(result.output, /gate-test fail qa later test that must fail/);
});

test("process.exit(0) fails every way a file can register a test", () => {
  const dir = join(nodeFixtures, "exit-styles");
  const expected: Record<string, readonly string[]> = {
    "alias.test.ts": ["alias early", "alias later"],
    "default.test.ts": ["default early", "default later"],
    "describe.test.ts": ["describe early", "describe later"],
    "helper.test.ts": ["helper early", "helper later"],
    "it.test.ts": ["it early", "it later"],
    "local.test.ts": ["local early", "local later"],
    "middle.test.ts": ["middle early", "middle later"],
    "namespace.test.ts": ["namespace early", "namespace later"],
    "options.test.ts": ["options early", "options later"],
    "renamed-it.test.ts": ["renamed-it early", "renamed-it later"],
    "renamed-test.test.ts": ["renamed-test early", "renamed-test later"],
    "require.test.ts": ["require early", "require later"],
    "subtest.test.ts": ["subtest early", "subtest inner", "subtest later"],
    "suite.test.ts": ["suite early", "suite later"],
    "template.test.ts": ["template early", "template later"],
    "really.test.ts": ["really early", "really later"],
  };
  const fileLevel = [
    "after.test.ts",
    "afterEach.test.ts",
    "before.test.ts",
    "beforeEach.test.ts",
    "toplevel.test.ts",
  ];
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".test.ts"))
    .sort();
  assert.deepEqual(files, [...Object.keys(expected), ...fileLevel].sort());
  const result = runNodeTests(files.map((name) => join(dir, name)));
  assert.notEqual(result.status, 0, result.output);
  const failed = new Set(
    result.output
      .split("\n")
      .filter((line) => line.startsWith("gate-test fail "))
      .map((line) => line.slice("gate-test fail ".length)),
  );
  for (const [file, names] of Object.entries(expected)) {
    for (const name of names) assert.ok(failed.has(name), `${file} ${result.output}`);
  }
  for (const file of fileLevel) {
    assert.ok(
      [...failed].some((name) => name.endsWith(`/${file}`)),
      `${file} ${result.output}`,
    );
  }
  assert.equal(failed.has("middle before"), false, result.output);
});

test("a file that finishes every test still passes", () => {
  const dir = createTempDir("trio-pass-");
  try {
    const file = join(dir, "passes.test.ts");
    writeFileSync(
      file,
      'import { describe, test } from "node:test";\ntest("one", () => {});\ndescribe("group", () => { test("two", () => {}); });\n',
    );
    const empty = join(dir, "empty.test.ts");
    writeFileSync(empty, "export const value = 1;\n");
    const result = runNodeTests([file, empty]);
    assert.equal(result.status, 0, result.output);
    assert.equal(result.output.includes("gate-test fail"), false);
  } finally {
    deleteTempDir(dir);
  }
});

test("the runner prints a test start before the file finishes", async () => {
  const dir = createTempDir("trio-live-");
  try {
    const file = join(dir, "slow.test.ts");
    writeFileSync(
      file,
      'import { test } from "node:test";\ntest("slow", async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });\n',
    );
    const chunks: string[] = [];
    const result = await runNodeTestsLive([file], 1, (chunk, fd) => {
      if (fd === 1) chunks.push(chunk);
    });
    assert.equal(result.status, 0, result.output);
    const streamed = chunks.join("");
    const startAt = streamed.indexOf("gate-test start slow");
    const finishedAt = streamed.search(/\bok \d+ - slow\b/);
    assert.ok(startAt >= 0, streamed);
    assert.ok(finishedAt > startAt, streamed);
  } finally {
    deleteTempDir(dir);
  }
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
        specs: [{ file: "apps/payments/web/tests/payments.spec.ts", tests: [{ results: [{ retry: 1 }] }] }],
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
    const rel = "apps/payments/api/tests/nested/more.test.ts";
    mkdirSync(join(dir, "apps/payments/api/tests/nested"), { recursive: true });
    writeFileSync(join(dir, rel), "import { test } from 'node:test';\ntest('ok', () => {});\n");
    assert.deepEqual(unrunTestProblems(dir), []);
  } finally {
    deleteTempDir(dir);
  }
});

test("a spec the playwright run does not include is rejected", () => {
  const dir = createTempDir("trio-spec-");
  try {
    mkdirSync(join(dir, "apps/payments/api/tests"), { recursive: true });
    mkdirSync(join(dir, "apps/payments/web/tests/nested"), { recursive: true });
    mkdirSync(join(dir, "apps/payments/web/tests"), { recursive: true });
    writeFileSync(join(dir, "apps/payments/api/tests/flow.spec.ts"), "test('nope', () => {});\n");
    writeFileSync(join(dir, "apps/payments/web/tests/nested/extra.spec.ts"), "test('nope', () => {});\n");
    writeFileSync(join(dir, "apps/payments/web/tests/payments.spec.ts"), "test('seen', () => {});\n");
    writeFileSync(
      join(dir, "playwright.config.ts"),
      'export default { testDir: "./apps/payments/web/tests", testMatch: "*.spec.ts", retries: 0 };\n',
    );
    const problems = unrunTestProblems(dir).join("\n");
    assert.match(problems, /Fix:/);
    assert.match(problems, /apps\/payments\/api\/tests\/flow\.spec\.ts/);
    assert.match(problems, /apps\/payments\/web\/tests\/nested\/extra\.spec\.ts/);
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
    /The dynamic-load ban applies to team folders only \(apps\/<team>\/api, apps\/<team>\/web, and config\/teams\/\), not to platform\/\./,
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
    /The plain stack accepts only \.ts and \.tsx source\. Data files may use \.json or \.yaml\. A stack profile in config\/stacks may add extensions, and an extension it does not list is rejected\. The profile id is the stack field on the team file\. Omitted, the stack is plain\./,
  );
  assert.match(
    spec,
    /The only way to bring code into a team folder is a static import or export with a string literal specifier\. The gate resolves timer and I\/O bindings with the TypeScript compiler, so a rename, an alias, whitespace, or a comment cannot hide them\. Dynamic import\(\), require\(\), and import\.meta\.resolve are rejected\. process, globalThis, global, module, exports, eval, and Function are rejected, including through an alias, unless the team's stack profile lists that binding and the file is one the profile allows\. Reading the constructor property is rejected, including a key that folds to constructor, a binding that destructures constructor, and a let that is assigned constructor\. The imports check and the timer scan use that one constructor scan\. A computed element access whose key does not fold is rejected because the property cannot be resolved\. A copied test file that only adds a comment does not count as a new test\./,
  );
});

test("the test runner main rejects a raised retry and does not need a manifest", () => {
  const dir = createTempDir("trio-main-");
  try {
    mkdirSync(join(dir, "platform/gate/src"), { recursive: true });
    for (const file of ["run-tests.ts", "gate-test-reporter.ts", "exit-hook.ts", "temp-dir.ts", "is-main.ts", "repo-root.ts", "pr-diff.ts", "scan-roots.ts", "select-tests.ts", "stack-profile.ts", "stack-adapters.ts", "pnpm-store.ts", "test-shard.ts", "runner-toolchain-load.ts"]) {
      copyFileSync(join(root, "platform/gate/src", file), join(dir, "platform/gate/src", file));
    }
    mkdirSync(join(dir, "config"), { recursive: true });
    copyFileSync(join(root, "config/runner-toolchain.json"), join(dir, "config/runner-toolchain.json"));
    writeFileSync(join(dir, "pnpm-workspace.yaml"), "packages: []\n");
    symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");
    mkdirSync(join(dir, "apps/payments/api/tests/nested"), { recursive: true });
    writeFileSync(
      join(dir, "apps/payments/api/tests/nested/more.test.ts"),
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
    for (const file of ["run-tests.ts", "gate-test-reporter.ts", "exit-hook.ts", "temp-dir.ts", "is-main.ts", "repo-root.ts", "pr-diff.ts", "scan-roots.ts", "select-tests.ts", "stack-profile.ts", "stack-adapters.ts", "pnpm-store.ts", "test-shard.ts", "runner-toolchain-load.ts"]) {
      copyFileSync(join(root, "platform/gate/src", file), join(dir, "platform/gate/src", file));
    }
    mkdirSync(join(dir, "config"), { recursive: true });
    copyFileSync(join(root, "config/runner-toolchain.json"), join(dir, "config/runner-toolchain.json"));
    writeFileSync(join(dir, "pnpm-workspace.yaml"), "packages: []\n");
    symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");
    mkdirSync(join(dir, "apps/payments/api/tests"), { recursive: true });
    const testFile = "apps/payments/api/tests/ok.test.ts";
    writeFileSync(join(dir, testFile), "import { test } from 'node:test';\ntest('ok', () => {});\n");
    writeFileSync(join(dir, "playwright.config.ts"), "export default { retries: 0 };\n");
    writeFileSync(join(dir, "apps/payments/api/tests/flow.spec.ts"), "test('nope', () => {});\n");
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "platform/gate/src/run-tests.ts"],
      { cwd: dir, encoding: "utf8" },
    );
    const output = `${result.stdout}\n${result.stderr}`;
    assert.notEqual(result.status, 0, output);
    assert.match(output, /Fix:/);
    assert.match(output, /apps\/payments\/api\/tests\/flow\.spec\.ts/);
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

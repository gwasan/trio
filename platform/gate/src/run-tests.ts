import { spawnSync } from "node:child_process";
import { existsSync, globSync, readFileSync, readdirSync, statSync, writeFileSync, writeSync } from "node:fs";
import { availableParallelism } from "node:os";
import { basename, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

import { inFlightTests } from "./gate-test-reporter.ts";
import { isDirectRun } from "./is-main.ts";
import { createTempDir, deleteTempDir } from "./temp-dir.ts";
import { changedPaths } from "./pr-diff.ts";
import { repoRoot } from "./repo-root.ts";
import { isDeclaredBuildOutput } from "./stack-profile.ts";
import { explainNodeTests, formatTestSelection } from "./select-tests.ts";

// Longer than the README walkthrough (about 7 minutes on CI). A hung test fails by name.
const testTimeoutMs = 900_000;

const nodeTestGlobs = [
  "apps/**/api/tests/**/*.test.ts",
  "apps/**/web/tests/**/*.test.ts",
  "platform/**/tests/**/*.test.ts",
  "packages/**/tests/**/*.test.ts",
  "template/fixtures/demo/apps/**/api/tests/**/*.test.ts",
  "template/fixtures/demo/apps/**/web/tests/**/*.test.ts",
];
const testLike = /\.(?:test|spec)\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/;
const allowedTestFolder =
  /^apps\/[a-z0-9-]+\/(?:api|web)\/tests\/|^platform\/(?:.+\/)?tests\/|^packages\/(?:.+\/)?tests\/|^template\/fixtures\/demo\/apps\/[a-z0-9-]+\/(?:api|web)\/tests\//;

export function gateTestEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("NODE_TEST_")) delete env[key];
  }
  // packages/cli/src/gate-pack.ts reads this. Generated apps install a tarball of this commit.
  env.TRIO_GATE_PACK = "1";
  return env;
}

function testEnv(): NodeJS.ProcessEnv {
  return gateTestEnvironment();
}

function nodeTestFiles(root: string): string[] {
  return globSync(nodeTestGlobs, { cwd: root }).sort();
}

export function gateTestFiles(root: string): string[] {
  return [...new Set([...nodeTestFiles(root), ...playwrightRunFiles(root)].map((file) => file.replaceAll("\\", "/")))].sort();
}

function deployTestFiles(root: string): string[] {
  const script = join(root, "deploy/aws/check.sh");
  if (!existsSync(script)) return [];
  const found: string[] = [];
  for (const line of readFileSync(script, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("node ") || !trimmed.includes("--test")) continue;
    for (const token of trimmed.split(/\s+/)) {
      const name = token.replace(/^\.\//, "");
      if (name.includes("/") || !testLike.test(name)) continue;
      found.push(`deploy/aws/${name}`);
    }
  }
  return found;
}

function walk(dir: string, root: string, visit: (rel: string, name: string) => void): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git" || name === "spikes") continue;
    const path = join(dir, name);
    const rel = relative(root, path).replaceAll("\\", "/");
    if (isDeclaredBuildOutput(root, rel)) continue;
    if (rel === "platform/gate/fixtures" || rel.startsWith("platform/gate/fixtures/")) continue;
    // Stack scaffolds are copied into a team. They are not tests of this repository.
    if (rel === "config/stacks" || rel.startsWith("config/stacks/")) continue;
    if (statSync(path).isDirectory()) {
      walk(path, root, visit);
      continue;
    }
    visit(rel, name);
  }
}

function playwrightConfigFiles(root: string): string[] {
  const found: string[] = [];
  walk(root, root, (rel, name) => {
    if (name.startsWith("playwright.config.")) found.push(rel);
  });
  return found;
}

function playwrightRunFiles(root: string): string[] {
  const configPath = join(root, "playwright.config.ts");
  if (!existsSync(configPath)) return [];
  const text = readFileSync(configPath, "utf8");
  const dir = /testDir:\s*["']([^"']+)["']/.exec(text)?.[1]?.replace(/^\.\//, "");
  const match = /testMatch:\s*["']([^"']+)["']/.exec(text)?.[1];
  if (dir === undefined || match === undefined) return [];
  return globSync(join(dir, match), { cwd: root });
}

function teamTestFiles(root: string): string[] {
  const found: string[] = [];
  for (const area of ["apps"]) {
    walk(join(root, area), root, (rel, name) => {
      if (testLike.test(name)) found.push(rel);
    });
  }
  return found;
}

function scriptKind(file: string): ts.ScriptKind {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (file.endsWith(".js") || file.endsWith(".mjs") || file.endsWith(".cjs")) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function unwrap(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (ts.isParenthesizedExpression(current)) current = current.expression;
  return current;
}

function propertyNameText(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  if (!ts.isComputedPropertyName(name)) return undefined;
  const expression = name.expression;
  if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) return expression.text;
  return undefined;
}

function isLiteralZero(expression: ts.Expression): boolean {
  return ts.isNumericLiteral(expression) && expression.text === "0";
}

function isBadRetriesProperty(node: ts.Node): boolean {
  if (ts.isShorthandPropertyAssignment(node)) return node.name.text === "retries";
  if (!ts.isPropertyAssignment(node)) return false;
  if (propertyNameText(node.name) !== "retries") return false;
  return !isLiteralZero(node.initializer);
}

function subtreeHasBadRetries(node: ts.Node): boolean {
  if (isBadRetriesProperty(node)) return true;
  let found = false;
  ts.forEachChild(node, (child) => {
    if (subtreeHasBadRetries(child)) found = true;
  });
  return found;
}

function isConfigureCallee(expression: ts.Expression): boolean {
  const callee = unwrap(expression);
  if (ts.isIdentifier(callee) || ts.isPropertyAccessExpression(callee)) {
    const name = ts.isIdentifier(callee) ? callee.text : callee.name.text;
    return name === "configure";
  }
  if (!ts.isElementAccessExpression(callee)) return false;
  const argument = callee.argumentExpression;
  return argument !== undefined && ts.isStringLiteral(argument) && argument.text === "configure";
}

function hasRetryProblem(node: ts.Node, wholeFile: boolean): boolean {
  if (wholeFile && isBadRetriesProperty(node)) return true;
  if (ts.isCallExpression(node) && isConfigureCallee(node.expression)) {
    for (const argument of node.arguments) {
      if (!ts.isObjectLiteralExpression(argument) || subtreeHasBadRetries(argument)) return true;
    }
  }
  let found = false;
  ts.forEachChild(node, (child) => {
    if (hasRetryProblem(child, wholeFile)) found = true;
  });
  return found;
}

export function configuredRetryProblems(text: string, file: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(file));
  if (!hasRetryProblem(source, basename(file).startsWith("playwright.config."))) return [];
  return [
    `Fix: ${file} sets retries to something other than 0. The gate sets Playwright retries to 0 and a test file cannot raise that limit.`,
  ];
}

export function unrunTestProblems(root: string): string[] {
  const run = new Set([...nodeTestFiles(root), ...playwrightRunFiles(root)].map((file) => file.replaceAll("\\", "/")));
  const deployRun = new Set(deployTestFiles(root));
  const problems: string[] = [];
  const seen = new Set<string>();
  walk(root, root, (rel, name) => {
    if (!testLike.test(name)) return;
    const path = rel.replaceAll("\\", "/");
    if (seen.has(path)) return;
    seen.add(path);
    if (path.startsWith("deploy/aws/")) {
      if (!deployRun.has(path)) {
        problems.push(
          `Fix: ${path} is never run. Add it to the node --test command in deploy/aws/check.sh.`,
        );
      }
      return;
    }
    if (!allowedTestFolder.test(path)) {
      problems.push(
        `Fix: ${path} is outside the allowed test folders. Put it under apps/<team>/api/tests/, apps/<team>/web/tests/, platform/**/tests/, packages/**/tests/, or template/fixtures/demo/apps/<team>/api/tests/ or template/fixtures/demo/apps/<team>/web/tests/.`,
      );
      return;
    }
    if (!run.has(path)) {
      problems.push(
        `Fix: ${path} is never run. The gate discovers tests under the allowed test folders, and this file is not in that run.`,
      );
    }
  });
  return problems;
}

function retryProblems(root: string): string[] {
  const files = [...nodeTestFiles(root), ...teamTestFiles(root), ...playwrightConfigFiles(root)];
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    if (seen.has(file)) continue;
    seen.add(file);
    problems.push(...configuredRetryProblems(readFileSync(join(root, file), "utf8"), file));
  }
  return problems;
}

/** Writes the whole buffer. process.stdout.write plus process.exit drops the tail of a large log. */
export function writeFully(fd: number, text: string): void {
  const bytes = Buffer.from(text);
  let offset = 0;
  while (offset < bytes.length) {
    const wrote = writeSync(fd, bytes, offset, bytes.length - offset);
    if (wrote <= 0) return;
    offset += wrote;
  }
}

export function runNodeTests(
  files: readonly string[],
  concurrency?: number,
): { readonly status: number; readonly output: string } {
  if (files.length === 0) {
    return { status: 1, output: "Fix: the test runner found no test files.\n" };
  }
  const flightDir = createTempDir("trio-gate-flight-");
  const flight = join(flightDir, "tests");
  writeFileSync(flight, "");
  const reporter = fileURLToPath(new URL("./gate-test-reporter.ts", import.meta.url));
  const args = [
    "--experimental-strip-types",
    "--test",
    `--test-timeout=${testTimeoutMs}`,
    "--test-reporter",
    "tap",
    "--test-reporter-destination",
    "stdout",
    "--test-reporter",
    reporter,
    "--test-reporter-destination",
    join(flightDir, "reporter.txt"),
  ];
  if (concurrency !== undefined) args.push("--test-concurrency", String(concurrency));
  args.push(...files);
  const env = testEnv();
  env.TRIO_GATE_TEST_FLIGHT = flight;
  const result = spawnSync(process.execPath, args, {
    encoding: "utf8",
    env,
    maxBuffer: 64 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  const flightText = existsSync(flight) ? readFileSync(flight, "utf8") : "";
  deleteTempDir(flightDir);
  const running = inFlightTests(flightText);
  const summary = [
    `gate-test runner status=${result.status ?? "none"} signal=${result.signal ?? "none"}`,
    ...(running.length === 0 ? ["gate-test in-flight: none"] : running.map((name) => `gate-test in-flight: ${name}`)),
    ...(result.error === undefined ? [] : [`gate-test error: ${result.error.message}`]),
  ].join("\n");
  const problems = nodeTestOutputProblems(output);
  const childStatus = result.status ?? 1;
  const reported = `${output}${summary}\n${problems.join("\n")}${problems.length > 0 ? "\n" : ""}`;
  if (problems.length === 0) return { status: childStatus, output: reported };
  return { status: childStatus === 0 ? 1 : childStatus, output: reported };
}

export function nodeTestOutputProblems(output: string): string[] {
  const problems: string[] = [];
  const skipped = [...output.matchAll(/^# skipped (\d+)$/gm)].some((match) => Number(match[1]) > 0);
  if (skipped || /^ok .+ # SKIP$/m.test(output)) {
    problems.push(
      "Fix: a test was skipped. Remove test.skip, it.skip, and describe.skip. The gate does not allow a skipped test.",
    );
  }
  if (output.includes("'only' and 'runOnly' require the --test-only command-line option.")) {
    problems.push("Fix: remove test.only, it.only, and describe.only. The gate does not allow a focused test.");
  }
  const todo = [...output.matchAll(/^# todo (\d+)$/gm)].some((match) => Number(match[1]) > 0);
  if (todo || /^ok .+ # TODO$/m.test(output)) {
    problems.push("Fix: a test is still a todo. Remove test.todo. The gate does not allow a todo test.");
  }
  return problems;
}

function warmReadmeStore(root: string): number {
  const behaviour = fileURLToPath(new URL("./release-behaviour.ts", import.meta.url));
  const result = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--input-type=module",
      "--eval",
      `import { warmReadmeStore } from ${JSON.stringify(pathToFileURL(behaviour).href)}; warmReadmeStore();`,
    ],
    { cwd: root, stdio: "inherit" },
  );
  return result.status ?? 1;
}

if (isDirectRun(import.meta.url)) {
  const root = repoRoot(import.meta.url);
  const selection = explainNodeTests(nodeTestFiles(root), changedPaths(root, process.env));
  writeFully(2, formatTestSelection(selection));
  const files = selection.files.map((file) => join(root, file));
  const problems = [...retryProblems(root), ...unrunTestProblems(root)];
  // The README property installs a real app. Beside the walkthrough that file's
  // wall clock exceeds 30s, so it runs alone after the store is warm.
  const readme = files.filter((file) => file.endsWith("bug-properties-readme.test.ts"));
  const rest = files.filter((file) => !file.endsWith("bug-properties-readme.test.ts"));
  if (files.some((file) => /bug-properties-(?:readme|git|release)\.test\.ts$/.test(file))) {
    const warmed = warmReadmeStore(root);
    if (warmed !== 0) process.exit(warmed);
  }
  const parts = [
    ...(readme.length > 0 ? [runNodeTests(readme, 1)] : []),
    ...(rest.length > 0 ? [runNodeTests(rest, availableParallelism())] : []),
  ];
  if (parts.length === 0) parts.push(runNodeTests([], availableParallelism()));
  const output = parts.map((part) => part.output).join("");
  const status = parts.reduce((code, part) => (code === 0 ? part.status : code), 0);
  if (problems.length > 0) writeFully(2, `${problems.join("\n")}\n`);
  writeFully(1, output);
  process.exit(problems.length > 0 ? 1 : status);
}

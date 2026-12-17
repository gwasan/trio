import { spawnSync } from "node:child_process";
import { existsSync, globSync, readFileSync, readdirSync, statSync, writeFileSync, writeSync } from "node:fs";
import { availableParallelism } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

import { inFlightTests } from "./gate-test-reporter.ts";
import { isDirectRun } from "./is-main.ts";
import { createTempDir, deleteTempDir } from "./temp-dir.ts";
import { changedPaths } from "./pr-diff.ts";
import { repoRoot } from "./repo-root.ts";
import { isDeclaredBuildOutput } from "./stack-profile.ts";
import { selectNodeTests } from "./select-tests.ts";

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

function testEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("NODE_TEST_")) delete env[key];
  }
  return env;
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

function cleanName(value: string): string {
  return value.replaceAll("\t", " ").replaceAll("\n", " ").trim();
}

type BindingKind = "test" | "describe";

function runnerBindings(source: ts.SourceFile): Map<string, BindingKind> {
  const kind = new Map<string, BindingKind>();
  let grew = true;
  const consider = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      node.importClause !== undefined &&
      !node.importClause.isTypeOnly &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text === "node:test"
    ) {
      const clause = node.importClause;
      if (clause.name !== undefined && !kind.has(clause.name.text)) {
        kind.set(clause.name.text, "test");
        grew = true;
      }
      const bindings = clause.namedBindings;
      if (bindings !== undefined && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          if (element.isTypeOnly) continue;
          const imported = (element.propertyName ?? element.name).text;
          const next = imported === "test" || imported === "it" ? "test" : imported === "describe" ? "describe" : undefined;
          if (next !== undefined && !kind.has(element.name.text)) {
            kind.set(element.name.text, next);
            grew = true;
          }
        }
      }
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      const initializer = unwrap(node.initializer);
      const bound = ts.isIdentifier(initializer) ? kind.get(initializer.text) : undefined;
      if (bound !== undefined && !kind.has(node.name.text)) {
        kind.set(node.name.text, bound);
        grew = true;
      }
    }
    ts.forEachChild(node, consider);
  };
  while (grew) {
    grew = false;
    consider(source);
  }
  return kind;
}

function isBoundCallee(expression: ts.Expression, names: ReadonlySet<string>, properties: readonly string[]): boolean {
  const node = unwrap(expression);
  if (ts.isIdentifier(node)) return names.has(node.text);
  if (!ts.isPropertyAccessExpression(node)) return false;
  if (!properties.includes(node.name.text)) return false;
  const object = unwrap(node.expression);
  return ts.isIdentifier(object) && names.has(object.text);
}

function literalTestName(expression: ts.Expression): string | undefined {
  const node = unwrap(expression);
  if (!ts.isStringLiteral(node) && !ts.isNoSubstitutionTemplateLiteral(node)) return undefined;
  const name = cleanName(node.text);
  return name === "" ? undefined : name;
}

function callbackBody(node: ts.CallExpression): ts.Node | undefined {
  for (const argument of node.arguments) {
    const value = unwrap(argument);
    if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) return value.body;
  }
  return undefined;
}

/** Test names registered when the file loads: top-level calls and calls inside describe. */
function declaredTests(text: string, file: string): { readonly names: string[]; readonly dynamic: boolean } {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(file));
  const kind = runnerBindings(source);
  const tests = new Set<string>();
  const describes = new Set<string>();
  for (const [name, bound] of kind) {
    if (bound === "test") tests.add(name);
    else describes.add(name);
  }
  const names: string[] = [];
  let dynamic = false;
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) return;
    if (ts.isCallExpression(node) && isBoundCallee(node.expression, tests, ["only", "skip", "todo"])) {
      const first = node.arguments[0];
      if (first !== undefined) {
        const name = literalTestName(first);
        if (name === undefined) dynamic = true;
        else names.push(name);
      }
      return;
    }
    if (ts.isCallExpression(node) && isBoundCallee(node.expression, describes, ["only", "skip"])) {
      const body = callbackBody(node);
      if (body !== undefined && ts.isBlock(body)) {
        for (const statement of body.statements) visit(statement);
      } else if (body !== undefined) visit(body);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { names, dynamic };
}

function isFileResult(name: string, file: string): boolean {
  return name === file || resolve(name) === resolve(file);
}

function flightRows(flightText: string, file: string): { kind: string; name: string; fileResult: boolean }[] {
  const key = resolve(file);
  const rows: { kind: string; name: string; fileResult: boolean }[] = [];
  for (const line of flightText.split("\n")) {
    const [kind, name, reportedFile] = line.split("\t");
    if ((kind !== "end" && kind !== "fail") || name === undefined || name === "" || reportedFile === undefined) continue;
    if (reportedFile !== file && resolve(reportedFile) !== key) continue;
    rows.push({ kind, name, fileResult: isFileResult(name, reportedFile) });
  }
  return rows;
}

function namesNotReported(declared: readonly string[], reported: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const name of reported) counts.set(name, (counts.get(name) ?? 0) + 1);
  const missing: string[] = [];
  for (const name of declared) {
    const count = counts.get(name) ?? 0;
    if (count === 0) missing.push(name);
    else counts.set(name, count - 1);
  }
  return missing;
}

/**
 * node --test reports a child that calls process.exit(0) as one passing test
 * named the file. Tests that never got a pass or fail result are named here.
 */
function unreportedTestNames(files: readonly string[], flightText: string): string[] {
  const missing: string[] = [];
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const declared = declaredTests(text, file);
    const rows = flightRows(flightText, file);
    const reported = rows.filter((row) => !row.fileResult).map((row) => row.name);
    missing.push(...namesNotReported(declared.names, reported));
    const passedAsFile = rows.some((row) => row.fileResult && row.kind === "end");
    if (declared.names.length === 0 && declared.dynamic && reported.length === 0 && passedAsFile) missing.push(file);
  }
  return missing;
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
  const missing = unreportedTestNames(files, flightText);
  const summary = [
    `gate-test runner status=${result.status ?? "none"} signal=${result.signal ?? "none"}`,
    ...(running.length === 0 ? ["gate-test in-flight: none"] : running.map((name) => `gate-test in-flight: ${name}`)),
    ...(result.error === undefined ? [] : [`gate-test error: ${result.error.message}`]),
  ].join("\n");
  const problems = [
    ...nodeTestOutputProblems(output),
    ...missing.map((name) => `Fix: ${name} did not report a result. The process exited before the test runner finished.`),
  ];
  const named = missing.map((name) => `gate-test fail ${name}`);
  const childStatus = result.status ?? 1;
  const reported = `${output}${named.length > 0 ? `${named.join("\n")}\n` : ""}${summary}\n${problems.join("\n")}${problems.length > 0 ? "\n" : ""}`;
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
  const files = selectNodeTests(nodeTestFiles(root), changedPaths(root, process.env)).map((file) => join(root, file));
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

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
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
import { withSharedPnpmStore } from "./pnpm-store.ts";
import { explainNodeTests, formatTestSelection } from "./select-tests.ts";
import { nodeTestFiles, scaffoldingTestFiles, shardTestFiles, testShardFromEnv } from "./test-shard.ts";
import { loadRunnerToolchain } from "./runner-toolchain-load.ts";

// Longer than the README walkthrough (about 7 minutes on CI). A hung test fails by name.
const testTimeoutMs = 900_000;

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
  const root = repoRoot(import.meta.url);
  const declaration = loadRunnerToolchain(root);
  if (env.AWS_REGION === undefined || env.AWS_REGION === "") env.AWS_REGION = declaration.awsRegion;
  if (env.TRIO_LINT_MODULES === undefined || env.TRIO_LINT_MODULES === "") {
    env.TRIO_LINT_MODULES = join(root, declaration.lintModules);
  }
  const bin = join(root, "node_modules", ".bin");
  env.PATH = `${bin}${env.PATH === undefined || env.PATH === "" ? "" : `:${env.PATH}`}`;
  return withSharedPnpmStore(env);
}

function testEnv(): NodeJS.ProcessEnv {
  return gateTestEnvironment();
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
    if (name === "node_modules" || name === ".git" || name === "spikes" || name === ".pnpm-shared-store") continue;
    const path = join(dir, name);
    const rel = relative(root, path).replaceAll("\\", "/");
    if (isDeclaredBuildOutput(root, rel)) continue;
    if (rel === "platform/gate/fixtures" || rel.startsWith("platform/gate/fixtures/")) continue;
    // Stack scaffolds are copied into a team. They are not tests of this repository.
    if (rel === "config/stacks" || rel.startsWith("config/stacks/")) continue;
    const stat = statIfPresent(path);
    if (stat === undefined) continue;
    if (stat.isDirectory()) {
      walk(path, root, visit);
      continue;
    }
    visit(rel, name);
  }
}

function statIfPresent(path: string): ReturnType<typeof statSync> | undefined {
  try {
    return statSync(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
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
  const dir = /testDir:\s*["']([^"']+)["']/.exec(text)?.[1]?.replace(/^\.\//, "") ?? ".";
  const single = /testMatch:\s*["']([^"']+)["']/.exec(text)?.[1];
  const listed = [...text.matchAll(/testMatch:\s*\[([\s\S]*?)\]/g)].flatMap((block) =>
    [...(block[1] ?? "").matchAll(/["']([^"']+)["']/g)].map((item) => item[1] ?? ""),
  );
  const matches = listed.length > 0 ? listed : single === undefined ? [] : [single];
  if (matches.length === 0) return [];
  return matches.flatMap((match) => globSync(dir === "." || dir === "" ? match : join(dir, match), { cwd: root }));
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

const pause = new Int32Array(new SharedArrayBuffer(4));
const blockingFds = new Set<number>();

function isRetryableWrite(error: unknown): boolean {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return code === "EAGAIN" || code === "EWOULDBLOCK";
}

function ensureBlocking(fd: number): void {
  if (blockingFds.has(fd)) return;
  blockingFds.add(fd);
  const stream = fd === 1 ? process.stdout : fd === 2 ? process.stderr : undefined;
  const handle = (stream as { _handle?: { setBlocking?: (blocking: boolean) => void } } | undefined)?._handle;
  handle?.setBlocking?.(true);
}

/** Writes the whole buffer. process.stdout.write plus process.exit drops the tail of a large log. */
export function writeFully(fd: number, text: string): void {
  ensureBlocking(fd);
  const bytes = Buffer.from(text);
  let offset = 0;
  while (offset < bytes.length) {
    try {
      const wrote = writeSync(fd, bytes, offset, bytes.length - offset);
      if (wrote <= 0) return;
      offset += wrote;
    } catch (error) {
      if (!isRetryableWrite(error)) throw error;
      Atomics.wait(pause, 0, 0, 2);
    }
  }
}

function isFileResult(name: string, file: string): boolean {
  return name === file || resolve(name) === resolve(file);
}

/**
 * reallyExit drops the child's own results. The exit note names that file.
 * Unfinished tests noted beside it are named too. A file that never calls
 * reallyExit, including a file with no tests, is not in this list.
 */
function hiddenTestNames(flightText: string): string[] {
  type Counts = Map<string, number>;
  type Bucket = { reported: Counts; registered: Counts; exited: boolean };
  const files = new Map<string, Bucket>();
  const tally = (file: string): Bucket => {
    const key = resolve(file);
    const found = files.get(key);
    if (found !== undefined) return found;
    const created = { reported: new Map(), registered: new Map(), exited: false };
    files.set(key, created);
    return created;
  };
  const add = (counts: Counts, name: string): void => {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  };
  for (const line of flightText.split("\n")) {
    const [kind, name, file] = line.split("\t");
    if (name === undefined || name === "" || file === undefined || file === "") continue;
    if (kind === "exited") {
      tally(file).exited = true;
      continue;
    }
    if (isFileResult(name, file)) continue;
    const bucket = tally(file);
    if (kind === "end" || kind === "fail") add(bucket.reported, name);
    else if (kind === "registered") add(bucket.registered, name);
  }
  const missing: string[] = [];
  for (const [file, bucket] of files) {
    if (bucket.exited) missing.push(file);
    for (const [name, count] of bucket.registered) {
      const gap = count - (bucket.reported.get(name) ?? 0);
      for (let index = 0; index < gap; index += 1) missing.push(name);
    }
  }
  return missing;
}

const maxBuffer = 64 * 1024 * 1024;

type NodeChild = {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error;
};

export type NodeTestRun = {
  readonly status: number;
  readonly output: string;
  /** The lines written after the child's own output. The live runner prints only this. */
  readonly report: string;
};

function nodeTestLaunch(
  files: readonly string[],
  concurrency: number | undefined,
): { readonly args: string[]; readonly env: NodeJS.ProcessEnv; readonly flightDir: string } {
  const flightDir = createTempDir("trio-gate-flight-");
  const flight = join(flightDir, "tests");
  writeFileSync(flight, "");
  const reporter = fileURLToPath(new URL("./gate-test-reporter.ts", import.meta.url));
  const exitHook = new URL("./exit-hook.ts", import.meta.url).href;
  const args = [
    "--experimental-strip-types",
    "--import",
    exitHook,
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
  return { args, env, flightDir };
}

function finishNodeTests(child: NodeChild, flightDir: string): NodeTestRun {
  const flight = join(flightDir, "tests");
  const flightText = existsSync(flight) ? readFileSync(flight, "utf8") : "";
  deleteTempDir(flightDir);
  const childOutput = `${child.stdout}${child.stderr}`;
  const running = inFlightTests(flightText);
  const missing = hiddenTestNames(flightText);
  const summary = [
    `gate-test runner status=${child.status ?? "none"} signal=${child.signal ?? "none"}`,
    ...(running.length === 0 ? ["gate-test in-flight: none"] : running.map((name) => `gate-test in-flight: ${name}`)),
    ...(child.error === undefined ? [] : [`gate-test error: ${child.error.message}`]),
  ].join("\n");
  const problems = [
    ...nodeTestOutputProblems(childOutput),
    ...missing.map((name) => `Fix: ${name} did not report a result. The process exited before the test runner finished.`),
  ];
  const named = missing.map((name) => `gate-test fail ${name}`);
  const report = `${named.length > 0 ? `${named.join("\n")}\n` : ""}${summary}\n${problems.join("\n")}${problems.length > 0 ? "\n" : ""}`;
  const output = `${childOutput}${report}`;
  const childStatus = child.status ?? 1;
  if (problems.length === 0) return { status: childStatus, output, report };
  return { status: childStatus === 0 ? 1 : childStatus, output, report };
}

function emptyNodeTests(): NodeTestRun {
  const output = "Fix: the test runner found no test files.\n";
  return { status: 1, output, report: output };
}

export function runNodeTests(files: readonly string[], concurrency?: number): NodeTestRun {
  if (files.length === 0) return emptyNodeTests();
  const launch = nodeTestLaunch(files, concurrency);
  const result = spawnSync(process.execPath, launch.args, {
    encoding: "utf8",
    env: launch.env,
    maxBuffer,
  });
  return finishNodeTests(
    {
      status: result.status,
      signal: result.signal,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      ...(result.error === undefined ? {} : { error: result.error }),
    },
    launch.flightDir,
  );
}

function appendCapped(current: string, chunk: string): { readonly text: string; readonly overflow: boolean } {
  if (current.length >= maxBuffer) return { text: current, overflow: true };
  const next = current + chunk;
  if (next.length <= maxBuffer) return { text: next, overflow: false };
  return { text: next.slice(0, maxBuffer), overflow: true };
}

/** Same run as runNodeTests, writing each child chunk as it arrives. */
export async function runNodeTestsLive(
  files: readonly string[],
  concurrency: number | undefined,
  onData: (chunk: string, fd: 1 | 2) => void,
): Promise<NodeTestRun> {
  if (files.length === 0) return emptyNodeTests();
  const launch = nodeTestLaunch(files, concurrency);
  const child: ChildProcess = spawn(process.execPath, launch.args, { env: launch.env });
  let stdout = "";
  let stderr = "";
  let overflow = false;
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    onData(chunk, 1);
    const next = appendCapped(stdout, chunk);
    stdout = next.text;
    overflow = overflow || next.overflow;
  });
  child.stderr?.on("data", (chunk: string) => {
    onData(chunk, 2);
    const next = appendCapped(stderr, chunk);
    stderr = next.text;
    overflow = overflow || next.overflow;
  });
  const closed = await new Promise<{ status: number | null; signal: NodeJS.Signals | null; error?: Error }>((done) => {
    let error: Error | undefined;
    child.once("error", (cause: Error) => {
      error = cause;
    });
    child.once("close", (status, signal) => {
      done(error === undefined ? { status, signal } : { status, signal, error });
    });
  });
  const error = overflow ? new Error("stdout maxBuffer length exceeded") : closed.error;
  return finishNodeTests(
    {
      status: closed.status,
      signal: closed.signal,
      stdout,
      stderr,
      ...(error === undefined ? {} : { error }),
    },
    launch.flightDir,
  );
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
    { cwd: root, stdio: "inherit", env: gateTestEnvironment() },
  );
  return result.status ?? 1;
}

async function runGate(): Promise<void> {
  const root = repoRoot(import.meta.url);
  const discovered = nodeTestFiles(root);
  const full = process.env.TRIO_TEST_FULL === "1";
  const selection = full
    ? { files: discovered, reason: "the full shard list runs" }
    : explainNodeTests(discovered, changedPaths(root, process.env));
  writeFully(2, formatTestSelection(selection));
  const shard = testShardFromEnv(process.env);
  const selected = shard === undefined ? selection.files : shardTestFiles(selection.files, shard.shard, shard.shards);
  if (shard !== undefined) {
    writeFully(2, `shard ${shard.shard}/${shard.shards}: ${selected.length} test files\n`);
  }
  const files = selected.map((file) => join(root, file));
  const problems = [...retryProblems(root), ...unrunTestProblems(root)];
  // The README property installs a real app, and the release property packs a
  // tarball. Each runs alone, through the live runner, after the store is warm.
  const alone = files.filter((file) => /bug-properties-(?:readme|release)\.test\.ts$/.test(file));
  const rest = files.filter((file) => !alone.includes(file));
  const needsWarmStore =
    files.some((file) => /bug-properties-(?:readme|git|release)\.test\.ts$/.test(file)) ||
    selected.some((file) => scaffoldingTestFiles.includes(file));
  if (needsWarmStore) {
    const warmed = warmReadmeStore(root);
    if (warmed !== 0) process.exit(warmed);
  }
  const run = (selected: readonly string[], concurrency: number) =>
    runNodeTestsLive(selected, concurrency, (chunk, fd) => writeFully(fd, chunk));
  const parts = [
    ...(alone.length > 0 ? [await run(alone, 1)] : []),
    ...(rest.length > 0 ? [await run(rest, availableParallelism())] : []),
  ];
  if (parts.length === 0) parts.push(await run([], availableParallelism()));
  for (const part of parts) writeFully(1, part.report);
  if (problems.length > 0) writeFully(2, `${problems.join("\n")}\n`);
  const status = parts.reduce((code, part) => (code === 0 ? part.status : code), 0);
  process.exit(problems.length > 0 ? 1 : status);
}

if (isDirectRun(import.meta.url)) {
  void runGate();
}

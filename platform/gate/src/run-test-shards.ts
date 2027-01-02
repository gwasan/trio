import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";
import {
  TEST_SHARD_COUNT,
  ciShardFiles,
  localShardFiles,
  nodeTestFiles,
} from "./test-shard.ts";
import { loadRunnerToolchain, preflightProblems, probeRunnerToolchain } from "./runner-toolchain.ts";
import { setupRunnerToolchain } from "./setup-runner-toolchain.ts";

function parseArgs(argv: readonly string[]): { list: boolean; shard: number | undefined } {
  let list = false;
  let shard: number | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--list") {
      list = true;
      continue;
    }
    if (arg === "--shard") {
      const value = argv[index + 1];
      const parsed = Number(value);
      if (value === undefined || !Number.isInteger(parsed) || parsed < 1 || parsed > TEST_SHARD_COUNT) {
        throw new Error(`Fix: --shard needs a whole number from 1 to ${TEST_SHARD_COUNT}.`);
      }
      shard = parsed;
      index += 1;
      continue;
    }
    throw new Error("Fix: use --list and optionally --shard N.");
  }
  return { list, shard };
}

function dockerAvailable(): boolean {
  const result = spawnSync("docker", ["info"], { encoding: "utf8", timeout: 10_000 });
  return result.status === 0;
}

function printCounts(root: string, shard: number | undefined): void {
  const local = new Set<string>();
  const ci = new Set<string>();
  const shards = shard === undefined ? range(TEST_SHARD_COUNT) : [shard];
  for (const current of shards) {
    const localFiles = localShardFiles(root, current);
    const ciFiles = ciShardFiles(root, current);
    for (const file of localFiles) local.add(file);
    for (const file of ciFiles) ci.add(file);
    process.stdout.write(`shard ${current}/${TEST_SHARD_COUNT}: ${localFiles.length} test files\n`);
  }
  process.stdout.write(`local: ${local.size}\n`);
  process.stdout.write(`ci: ${ci.size}\n`);
  process.stdout.write(`source: ${nodeTestFiles(root).length}\n`);
}

function range(count: number): number[] {
  return Array.from({ length: count }, (_, index) => index + 1);
}

function runShard(root: string, shard: number): number {
  process.stderr.write(`shard ${shard}/${TEST_SHARD_COUNT}\n`);
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "platform/gate/src/run-tests.ts"], {
    cwd: root,
    stdio: "inherit",
    env: {
      ...process.env,
      TRIO_TEST_FULL: "1",
      TRIO_TEST_SHARD: String(shard),
      TRIO_TEST_SHARDS: String(TEST_SHARD_COUNT),
    },
  });
  return result.status ?? 1;
}

function requireToolchain(root: string): void {
  const declaration = loadRunnerToolchain(root);
  if (process.env.AWS_REGION === undefined || process.env.AWS_REGION === "") {
    process.env.AWS_REGION = declaration.awsRegion;
  }
  if (process.env.TRIO_LINT_MODULES === undefined || process.env.TRIO_LINT_MODULES === "") {
    process.env.TRIO_LINT_MODULES = join(root, declaration.lintModules);
  }
  const bin = join(root, "node_modules", ".bin");
  process.env.PATH = `${bin}${process.env.PATH === undefined || process.env.PATH === "" ? "" : `:${process.env.PATH}`}`;
  setupRunnerToolchain(root);
  const problems = preflightProblems(declaration, probeRunnerToolchain(root, declaration));
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    throw new Error("Fix: the runner toolchain preflight failed. The shard run did not start.");
  }
}

function main(): void {
  const root = repoRoot(import.meta.url);
  const parsed = parseArgs(process.argv.slice(2));
  if (!dockerAvailable()) {
    process.stderr.write(
      "Docker is not available. Tests that need Docker stay in the shard list and fail with that requirement. They are not skipped.\n",
    );
  }
  if (parsed.list) {
    printCounts(root, parsed.shard);
    return;
  }
  requireToolchain(root);
  const shards = parsed.shard === undefined ? range(TEST_SHARD_COUNT) : [parsed.shard];
  let status = 0;
  for (const shard of shards) {
    const shardStatus = runShard(root, shard);
    if (shardStatus !== 0 && status === 0) status = shardStatus;
  }
  process.exit(status);
}

if (isDirectRun(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Fix: the shard run failed.");
    process.exit(1);
  }
}

import { existsSync, globSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export const TEST_SHARD_COUNT = 4;

export const NODE_TEST_GLOBS: readonly string[] = [
  "apps/**/api/tests/**/*.test.ts",
  "apps/**/web/tests/**/*.test.ts",
  "platform/**/tests/**/*.test.ts",
  "packages/**/tests/**/*.test.ts",
  "template/fixtures/demo/apps/**/api/tests/**/*.test.ts",
  "template/fixtures/demo/apps/**/web/tests/**/*.test.ts",
];

export const TEST_SHARD_EXCLUSIONS: readonly { readonly path: string; readonly reason: string }[] = [
  {
    path: "platform/gate/fixtures/",
    reason: "Recorded fixtures for the test runner. They are inputs to runner tests, not tests of this repository.",
  },
  {
    path: "config/stacks/",
    reason: "Stack scaffold tests copied into a team. They are not tests of this repository.",
  },
  {
    path: "spikes/runtime/",
    reason: "Runtime spike tests. The spike gate step runs them after the spike package install.",
  },
];

export const scaffoldingTestFiles: readonly string[] = [
  "packages/cli/tests/release-walkthrough.test.ts",
  "platform/gate/tests/readme-install.test.ts",
  "packages/cli/tests/built-app-gate.test.ts",
  "packages/cli/tests/cli.test.ts",
  "packages/cli/tests/app-readme-commands.test.ts",
  "packages/cli/tests/stack-gate.test.ts",
  "platform/gate/tests/release-cold-install.test.ts",
];

const scaffoldingShard: Readonly<Record<string, number>> = {
  "packages/cli/tests/release-walkthrough.test.ts": 1,
  "platform/gate/tests/readme-install.test.ts": 2,
  "packages/cli/tests/built-app-gate.test.ts": 3,
  "packages/cli/tests/cli.test.ts": 4,
  "packages/cli/tests/app-readme-commands.test.ts": 2,
  "packages/cli/tests/stack-gate.test.ts": 3,
  "platform/gate/tests/release-cold-install.test.ts": 1,
};

export type TestShard = {
  readonly shard: number;
  readonly shards: number;
};

export function testShardFromEnv(env: NodeJS.ProcessEnv): TestShard | undefined {
  const shardRaw = env.TRIO_TEST_SHARD;
  const shardsRaw = env.TRIO_TEST_SHARDS;
  if ((shardRaw === undefined || shardRaw === "") && (shardsRaw === undefined || shardsRaw === "")) {
    return undefined;
  }
  const shard = Number(shardRaw);
  const shards = Number(shardsRaw);
  if (!Number.isInteger(shard) || !Number.isInteger(shards) || shards < 1 || shard < 1 || shard > shards) {
    throw new Error("Fix: TRIO_TEST_SHARD and TRIO_TEST_SHARDS must be whole numbers with 1 <= shard <= shards.");
  }
  return { shard, shards };
}

export function nodeTestFiles(root: string): string[] {
  return globSync([...NODE_TEST_GLOBS], { cwd: root })
    .map((file) => file.replaceAll("\\", "/"))
    .sort();
}

function unitShard(file: string, shards: number): number {
  let hash = 0;
  for (const char of file) hash = (hash * 33 + char.charCodeAt(0)) >>> 0;
  return (hash % shards) + 1;
}

export function shardForFile(file: string, shards: number): number {
  const pinned = scaffoldingShard[file];
  if (pinned !== undefined) return ((pinned - 1) % shards) + 1;
  return unitShard(file, shards);
}

export function shardTestFiles(files: readonly string[], shard: number, shards: number): string[] {
  return files.filter((file) => shardForFile(file, shards) === shard);
}

export function localShardFiles(root: string, shard: number): string[] {
  return shardTestFiles(nodeTestFiles(root), shard, TEST_SHARD_COUNT);
}

export function ciShardFiles(root: string, shard: number): string[] {
  return shardTestFiles(nodeTestFiles(root), shard, TEST_SHARD_COUNT);
}

export function shardPartitionProblems(files: readonly string[], shards: number): string[] {
  const seen = new Map<string, number>();
  const problems: string[] = [];
  for (let shard = 1; shard <= shards; shard += 1) {
    for (const file of shardTestFiles(files, shard, shards)) {
      const previous = seen.get(file);
      if (previous !== undefined) {
        problems.push(`Fix: ${file} is on shard ${previous} and shard ${shard}.`);
      }
      seen.set(file, shard);
    }
  }
  for (const file of files) {
    if (!seen.has(file)) problems.push(`Fix: ${file} is not on any shard.`);
  }
  return problems;
}

function excluded(path: string): boolean {
  return TEST_SHARD_EXCLUSIONS.some((entry) => {
    if (entry.path.endsWith("/")) return path === entry.path.slice(0, -1) || path.startsWith(entry.path);
    return path === entry.path;
  });
}

function walkTestFiles(dir: string, root: string, found: string[]): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git" || name === ".pnpm-shared-store") continue;
    const path = join(dir, name);
    const rel = relative(root, path).replaceAll("\\", "/");
    let stat;
    try {
      stat = statSync(path);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
      throw error;
    }
    if (stat.isDirectory()) {
      walkTestFiles(path, root, found);
      continue;
    }
    if (name.endsWith(".test.ts")) found.push(rel);
  }
}

export function unlistedShardProblems(root: string): string[] {
  const listed = new Set(nodeTestFiles(root));
  const problems: string[] = [];
  for (const entry of TEST_SHARD_EXCLUSIONS) {
    if (entry.reason.trim() === "") {
      problems.push(`Fix: exclusion ${entry.path} needs a reason.`);
    }
  }
  const found: string[] = [];
  walkTestFiles(root, root, found);
  for (const file of found.sort()) {
    if (listed.has(file) || excluded(file)) continue;
    problems.push(
      `Fix: ${file} is in neither the shard source nor the exclusion list. Add it to the shard source or record an exclusion with a reason.`,
    );
  }
  for (const file of listed) {
    if (!existsSync(join(root, file))) {
      problems.push(`Fix: ${file} is in the shard source and is missing from the tree.`);
    }
  }
  problems.push(...shardPartitionProblems([...listed], TEST_SHARD_COUNT));
  return problems;
}

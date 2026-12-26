export const TEST_SHARD_COUNT = 4;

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

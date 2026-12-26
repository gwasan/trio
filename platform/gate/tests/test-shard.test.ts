import assert from "node:assert/strict";
import { test } from "node:test";

import { gateTestFiles } from "../src/run-tests.ts";
import { repoRoot } from "../src/repo-root.ts";
import {
  TEST_SHARD_COUNT,
  scaffoldingTestFiles,
  shardPartitionProblems,
  shardTestFiles,
  testShardFromEnv,
} from "../src/test-shard.ts";

const root = repoRoot(import.meta.url);

test("four shards run every discovered test file once", () => {
  const files = gateTestFiles(root).filter((file) => file.endsWith(".test.ts"));
  assert.deepEqual(shardPartitionProblems(files, TEST_SHARD_COUNT), []);
  const counted = new Set<string>();
  for (let shard = 1; shard <= TEST_SHARD_COUNT; shard += 1) {
    for (const file of shardTestFiles(files, shard, TEST_SHARD_COUNT)) counted.add(file);
  }
  assert.equal(counted.size, files.length);
  for (const file of scaffoldingTestFiles) {
    assert.equal(files.includes(file), true, file);
  }
});

test("shard environment rejects a shard outside the range", () => {
  assert.equal(testShardFromEnv({}), undefined);
  assert.deepEqual(testShardFromEnv({ TRIO_TEST_SHARD: "2", TRIO_TEST_SHARDS: "4" }), { shard: 2, shards: 4 });
  assert.throws(() => testShardFromEnv({ TRIO_TEST_SHARD: "5", TRIO_TEST_SHARDS: "4" }), /TRIO_TEST_SHARD/);
});

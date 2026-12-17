import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import fc from "fast-check";

import { runNodeTests } from "../src/run-tests.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";
import { watchPropertyFile } from "./property-locks.ts";

watchPropertyFile();

const SEED = 20261216;
const RUNS = 100;

type ExitSample = {
  readonly total: number;
  readonly at: number;
  readonly code: 0 | 1;
};

function source(sample: ExitSample): string {
  const lines = ['import assert from "node:assert/strict";', 'import { test } from "node:test";', ""];
  for (let index = 0; index < sample.total; index += 1) {
    if (index === sample.at) lines.push(`test("t${index}", () => { process.exit(${sample.code}); });`);
    else if (index > sample.at) lines.push(`test("t${index}", () => { assert.equal(1, 2); });`);
    else lines.push(`test("t${index}", () => {});`);
  }
  return `${lines.join("\n")}\n`;
}

/** Names the runner recorded as failures. The line is the runner's record, not a message to match. */
function failedNames(output: string): Set<string> {
  const names = new Set<string>();
  for (const line of output.split("\n")) {
    const prefix = "gate-test fail ";
    if (line.startsWith(prefix)) names.add(line.slice(prefix.length));
  }
  return names;
}

function earlyExitFails(sample: ExitSample): boolean {
  const dir = createTempDir("trio-exit-property-");
  try {
    const file = join(dir, "early.test.ts");
    writeFileSync(file, source(sample));
    const result = runNodeTests([file]);
    if (result.status === 0) return false;
    const failed = failedNames(result.output);
    for (let index = sample.at; index < sample.total; index += 1) {
      if (!failed.has(`t${index}`)) return false;
    }
    return true;
  } finally {
    deleteTempDir(dir);
  }
}

test("process.exit at any point fails that test and every test after it", () => {
  assert.equal(SEED, 20261216);
  assert.ok(RUNS >= 100);
  const sample = fc.integer({ min: 1, max: 5 }).chain((total) =>
    fc.record({
      total: fc.constant(total),
      at: fc.integer({ min: 0, max: total - 1 }),
      code: fc.constantFrom(0 as const, 1 as const),
    }),
  );
  fc.assert(fc.property(sample, (value) => earlyExitFails(value)), { seed: SEED, numRuns: RUNS });
});

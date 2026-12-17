import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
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

const sample = fc.integer({ min: 1, max: 5 }).chain((total) =>
  fc.record({
    total: fc.constant(total),
    at: fc.integer({ min: 0, max: total - 1 }),
    code: fc.constantFrom(0 as const, 1 as const),
  }),
);

function source(value: ExitSample, index: number): string {
  const lines = ['import assert from "node:assert/strict";', 'import { test } from "node:test";', ""];
  for (let offset = 0; offset < value.total; offset += 1) {
    const name = `s${index}t${offset}`;
    if (offset === value.at) lines.push(`test("${name}", () => { process.exit(${value.code}); });`);
    else if (offset > value.at) lines.push(`test("${name}", () => { assert.equal(1, 2); });`);
    else lines.push(`test("${name}", () => {});`);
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

/**
 * One node --test run for every draw. Each draw is its own file, so a
 * process.exit in one file cannot hide another, and the file stays inside
 * the property-file budget.
 */
function runDraws(draws: readonly ExitSample[]): { readonly status: number; readonly failed: ReadonlySet<string> } {
  const dir = createTempDir("trio-exit-property-");
  try {
    const files = draws.map((value, index) => {
      const file = join(dir, `s${index}.test.ts`);
      writeFileSync(file, source(value, index));
      return file;
    });
    const result = runNodeTests(files, availableParallelism());
    return { status: result.status, failed: failedNames(result.output) };
  } finally {
    deleteTempDir(dir);
  }
}

function missingNames(value: ExitSample, index: number, failed: ReadonlySet<string>): string[] {
  const missing: string[] = [];
  for (let offset = value.at; offset < value.total; offset += 1) {
    const name = `s${index}t${offset}`;
    if (!failed.has(name)) missing.push(name);
  }
  return missing;
}

test("process.exit at any point fails that test and every test after it", () => {
  assert.equal(SEED, 20261216);
  assert.ok(RUNS >= 100);
  const draws = fc.sample(sample, { seed: SEED, numRuns: RUNS });
  assert.equal(draws.length, RUNS);
  const outcome = runDraws(draws);
  const byDraw = draws.map((value, index) => ({
    key: JSON.stringify(value),
    ok: outcome.status !== 0 && missingNames(value, index, outcome.failed).length === 0,
  }));
  const known = new Map<string, boolean>();
  for (const draw of byDraw) known.set(draw.key, (known.get(draw.key) ?? true) && draw.ok);

  fc.assert(
    fc.property(sample, (value) => {
      const recorded = known.get(JSON.stringify(value));
      if (recorded !== undefined) return recorded;
      const single = runDraws([value]);
      return single.status !== 0 && missingNames(value, 0, single.failed).length === 0;
    }),
    { seed: SEED, numRuns: RUNS },
  );
});

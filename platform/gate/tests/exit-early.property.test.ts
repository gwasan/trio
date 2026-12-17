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

const styles = [
  "test",
  "it",
  "renamed",
  "renamed-it",
  "default",
  "alias",
  "describe",
  "suite",
  "options",
  "template",
  "namespace",
  "helper",
  "local",
  "require",
  "really",
  "toplevel",
  "before",
  "beforeEach",
  "after",
  "afterEach",
] as const;

type Style = (typeof styles)[number];

const fileStyles = new Set<Style>(["toplevel", "before", "beforeEach", "after", "afterEach"]);

function isFileStyle(style: Style): style is "toplevel" | "before" | "beforeEach" | "after" | "afterEach" {
  return fileStyles.has(style);
}

type ExitSample = {
  readonly total: number;
  readonly at: number;
  readonly code: 0 | 1;
  readonly style: Style;
};

const sample = fc.integer({ min: 1, max: 5 }).chain((total) =>
  fc.record({
    total: fc.constant(total),
    at: fc.integer({ min: 0, max: total - 1 }),
    code: fc.constantFrom(0 as const, 1 as const),
    style: fc.constantFrom(...styles),
  }),
);

function call(style: Style, name: string, body: string): string {
  if (style === "it") return `it("${name}", () => { ${body} });`;
  if (style === "options") return `test("${name}", {}, () => { ${body} });`;
  if (style === "template") return `test(\`${name}\`, () => { ${body} });`;
  if (style === "namespace") return `nt.test("${name}", () => { ${body} });`;
  if (style === "helper") return `register("${name}", () => { ${body} });`;
  if (style === "alias" || style === "local" || style === "renamed" || style === "renamed-it") {
    return `check("${name}", () => { ${body} });`;
  }
  return `test("${name}", () => { ${body} });`;
}

function outsideSource(value: ExitSample, index: number): string {
  const tests: string[] = [];
  for (let offset = 0; offset < value.total; offset += 1) {
    const name = `s${index}t${offset}`;
    const body = offset >= value.at ? "assert.equal(1, 2);" : "";
    tests.push(`test("${name}", () => { ${body} });`);
  }
  if (value.style === "toplevel") {
    return [
      'import assert from "node:assert/strict";',
      'import { test } from "node:test";',
      "",
      ...tests.slice(0, value.at),
      `process.exit(${value.code});`,
      ...tests.slice(value.at),
      "",
    ].join("\n");
  }
  return [
    'import assert from "node:assert/strict";',
    `import { ${value.style}, test } from "node:test";`,
    "",
    `${value.style}(() => { process.exit(${value.code}); });`,
    ...tests,
    "",
  ].join("\n");
}

function source(value: ExitSample, index: number): string {
  if (isFileStyle(value.style)) return outsideSource(value, index);
  const header: Record<Exclude<Style, "toplevel" | "before" | "beforeEach" | "after" | "afterEach">, string> = {
    test: 'import { test } from "node:test";',
    it: 'import { it } from "node:test";',
    renamed: 'import { test as check } from "node:test";',
    "renamed-it": 'import { it as check } from "node:test";',
    default: 'import test from "node:test";',
    alias: 'import { test } from "node:test";\nconst check = test;',
    describe: 'import { describe, test } from "node:test";',
    suite: 'import { suite, test } from "node:test";',
    options: 'import { test } from "node:test";',
    template: 'import { test } from "node:test";',
    namespace: 'import * as nt from "node:test";',
    helper: 'import { test } from "node:test";\nfunction register(name: string, fn: () => void): void { test(name, fn); }',
    local: 'import { test } from "node:test";\nlet check: typeof test;\ncheck = test;',
    require:
      'import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\nconst { test } = require("node:test") as typeof import("node:test");',
    really: 'import { test } from "node:test";',
  };
  const lines = ['import assert from "node:assert/strict";', header[value.style], ""];
  const calls: string[] = [];
  for (let offset = 0; offset < value.total; offset += 1) {
    const name = `s${index}t${offset}`;
    const exit = value.style === "really" ? `process.reallyExit(${value.code});` : `process.exit(${value.code});`;
    const body = offset === value.at ? exit : offset > value.at ? "assert.equal(1, 2);" : "";
    calls.push(call(value.style, name, body));
  }
  if (value.style === "describe") lines.push(`describe("group", () => {\n${calls.join("\n")}\n});`);
  else if (value.style === "suite") lines.push(`suite("group", () => {\n${calls.join("\n")}\n});`);
  else lines.push(...calls);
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
  if (isFileStyle(value.style)) {
    const file = `s${index}.test.ts`;
    return [...failed].some((name) => name.endsWith(`/${file}`)) ? [] : [file];
  }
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
  assert.ok(styles.length >= 10);
  const required: ExitSample[] = [
    { total: 2, at: 0, code: 0, style: "toplevel" },
    { total: 2, at: 0, code: 0, style: "before" },
    { total: 2, at: 0, code: 0, style: "beforeEach" },
    { total: 2, at: 0, code: 0, style: "after" },
    { total: 2, at: 0, code: 0, style: "afterEach" },
    { total: 2, at: 0, code: 0, style: "really" },
  ];
  const draws = [...fc.sample(sample, { seed: SEED, numRuns: RUNS }), ...required];
  assert.equal(draws.length, RUNS + required.length);
  const seen = new Set(draws.map((value) => value.style));
  assert.ok(seen.has("namespace") && seen.has("helper") && seen.has("local") && seen.has("require"));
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

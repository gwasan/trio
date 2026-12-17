import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import Ajv2020Default from "ajv/dist/2020.js";

// ajv's published types describe a CommonJS module object. Node loads the class.
const Ajv2020 = Ajv2020Default as unknown as new (options?: { allErrors?: boolean; strict?: boolean }) => {
  compile: (schema: object) => (data: unknown) => boolean;
};
import fc from "fast-check";
import { parse } from "yaml";

import { STATES, type AcceptanceCheck, type WorkItem, type WorkState } from "../src/state-machine.js";
import { renderWorkItem } from "../src/work-item.js";

const SEED = 20261216;
const RUNS = 100;
const letters = fc.constantFrom(..."abcdefghij");

function repoRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (existsSync(path.join(dir, "pnpm-workspace.yaml")) && existsSync(path.join(dir, "config/schema/spec.schema.json"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error("Fix: config/schema/spec.schema.json was not found.");
    dir = parent;
  }
}

type TransitionFile = {
  states: string[];
  transitions: { from: string; to: string }[];
};

function reachableStates(file: TransitionFile): string[] {
  const start = file.states[0];
  if (start === undefined) return [];
  const next = new Map<string, string[]>();
  for (const edge of file.transitions) {
    const list = next.get(edge.from) ?? [];
    list.push(edge.to);
    next.set(edge.from, list);
  }
  const seen = new Set<string>();
  const queue = [start];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined || seen.has(current)) continue;
    seen.add(current);
    for (const target of next.get(current) ?? []) {
      if (!seen.has(target)) queue.push(target);
    }
  }
  return file.states.filter((state) => seen.has(state));
}

function frontMatter(markdown: string): Record<string, unknown> {
  const match = /^---\n([\s\S]*?)\n---/.exec(markdown);
  const yaml = match?.[1];
  if (yaml === undefined) throw new Error("Fix: the spec has no front matter.");
  const doc = parse(yaml) as unknown;
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
    throw new Error("Fix: the spec front matter must be a mapping.");
  }
  return doc as Record<string, unknown>;
}

function item(sample: {
  state: WorkState;
  stem: string;
  says: string;
  retryCount: number;
  stalled: boolean;
  checksLocked: boolean;
  screen: boolean;
  see: string;
  commit: string;
}): WorkItem {
  const check: AcceptanceCheck = sample.screen
    ? {
        number: 1,
        says: sample.says,
        test: `apps/payments/api/tests/${sample.stem}.test.ts`,
        screen: true,
        path: "/team/payments",
        see: [{ text: sample.see }],
      }
    : {
        number: 1,
        says: sample.says,
        test: `apps/payments/api/tests/${sample.stem}.test.ts`,
        screen: false,
      };
  return {
    identifier: `pay-${sample.stem}`,
    team: "payments",
    name: "work",
    state: sample.state,
    retryCount: sample.retryCount,
    stalled: sample.stalled,
    why: sample.says,
    checks: [check],
    checksLocked: sample.checksLocked,
    branch: `work/payments/pay-${sample.stem}`,
    commit: sample.commit,
    pullRequest: `https://example.invalid/pay-${sample.stem}`,
    verdict: sample.stalled ? "fail" : "pass",
    evidence: [`apps/payments/api/tests/${sample.stem}.test.ts`],
  };
}

/** The front matter trio run wrote before this fix. */
function legacyFrontMatter(work: WorkItem): string {
  const checks = work.checks
    .map(
      (check) =>
        `  - { number: ${check.number}, says: ${JSON.stringify(check.says)}, test: ${JSON.stringify(check.test)} }`,
    )
    .join("\n");
  return [
    "---",
    `identifier: ${work.identifier}`,
    `team: ${work.team}`,
    `state: ${work.state}`,
    `retry_count: ${work.retryCount}`,
    `stalled: ${work.stalled}`,
    `checks_locked: ${work.checksLocked}`,
    "checks:",
    checks,
    "---",
    `Why: ${work.why}`,
    "",
  ].join("\n");
}

test("every reachable spec state validates against spec.schema.json", () => {
  assert.equal(SEED, 20261216);
  assert.ok(RUNS >= 100);
  const root = repoRoot();
  const transitions = parse(readFileSync(path.join(root, "config/transitions.yaml"), "utf8")) as TransitionFile;
  const schema = JSON.parse(readFileSync(path.join(root, "config/schema/spec.schema.json"), "utf8")) as {
    properties: { state: { enum: string[] } };
  };
  const reachable = reachableStates(transitions);
  const enumStates = schema.properties.state.enum;
  assert.deepEqual([...reachable].sort(), [...enumStates].sort());
  assert.deepEqual(STATES.map((state) => state.replace(/[A-Z]/g, (letter, offset) => (offset === 0 ? letter.toLowerCase() : `-${letter.toLowerCase()}`))).sort(), [...enumStates].sort());
  const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
  const word = fc.string({ minLength: 1, maxLength: 8, unit: letters });
  const arbitrary = fc.record({
    state: fc.constantFrom(...STATES),
    stem: word,
    says: word,
    retryCount: fc.integer({ min: 0, max: 3 }),
    stalled: fc.boolean(),
    checksLocked: fc.boolean(),
    screen: fc.boolean(),
    see: word,
    commit: word,
  });
  const seen = new Set<string>();
  for (const state of STATES) {
    const markdown = renderWorkItem(
      item({
        state,
        stem: "a",
        says: "a",
        retryCount: 1,
        stalled: true,
        checksLocked: true,
        screen: false,
        see: "a",
        commit: "abc",
      }),
    );
    const doc = frontMatter(markdown);
    assert.equal(validate(doc), true, state);
    seen.add(String(doc.state));
  }
  fc.assert(
    fc.property(arbitrary, (sample) => {
      const markdown = renderWorkItem(item(sample));
      const doc = frontMatter(markdown);
      seen.add(String(doc.state));
      const keys = Object.keys(doc);
      const checks = doc.checks;
      return (
        validate(doc) === true &&
        keys.every((key) => key === "identifier" || key === "team" || key === "state" || key === "checks") &&
        enumStates.includes(String(doc.state)) &&
        doc.state !== sample.state &&
        Array.isArray(checks) &&
        checks.every((check) => typeof check === "object" && check !== null && typeof (check as { screen?: unknown }).screen === "boolean") &&
        !markdown.includes("retry_count") &&
        !markdown.includes("checks_locked") &&
        !markdown.includes("pull_request")
      );
    }),
    { seed: SEED, numRuns: RUNS },
  );
  assert.deepEqual([...seen].sort(), [...enumStates].sort());
  const slipped = fc.check(
    fc.property(arbitrary, (sample) => validate(frontMatter(legacyFrontMatter(item(sample)))) === true),
    { seed: SEED, numRuns: RUNS },
  );
  assert.equal(slipped.failed, true);
  assert.deepEqual(slipped.counterexample, [
    {
      state: "Requested",
      stem: "a",
      says: "a",
      retryCount: 0,
      stalled: false,
      checksLocked: false,
      screen: false,
      see: "a",
      commit: "a",
    },
  ]);
});

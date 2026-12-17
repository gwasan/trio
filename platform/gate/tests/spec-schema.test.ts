import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import fc from "fast-check";
import { parse, stringify } from "yaml";

import { addTeam } from "../../../packages/cli/src/add-team.ts";
import { gateSteps } from "../../../packages/cli/src/gate-steps.ts";
import { createApp } from "../../../packages/cli/src/new-app.ts";
import { specFrontMatterProblems } from "../src/check-spec.ts";
import { repoRoot } from "../src/repo-root.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";

const root = repoRoot(import.meta.url);

const validCheck = `  - number: 1
    says: show the fare
    test: apps/payments/web/tests/fare.spec.ts
    screen: false
`;

function specFile(team: string, name: string, body: string): string {
  return `---\nidentifier: ${name.replace(/\.md$/, "")}\nteam: ${team}\nstate: spec-drafted\nchecks:\n${body}---\n\nWhy: show the fare.\n`;
}

function place(dir: string, team: string, name: string, text: string): string {
  const folder = join(dir, "specs", team);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, name), text);
  return `specs/${team}/${name}`;
}

function problemsFor(text: string, team = "payments", name = "pay-1.md", files: readonly string[] = []): string[] {
  const dir = createTempDir("trio-spec-");
  try {
    place(dir, team, name, text);
    for (const file of files) {
      mkdirSync(join(dir, file, ".."), { recursive: true });
      writeFileSync(join(dir, file), "export {}\n");
    }
    return specFrontMatterProblems(dir, root);
  } finally {
    deleteTempDir(dir);
  }
}

const fareTest = "apps/payments/web/tests/fare.spec.ts";

test("a spec with no front matter fails", () => {
  const rel = "specs/payments/pay-1.md";
  assert.deepEqual(problemsFor("Why: there is no yaml block.\n"), [`Fix: ${rel} has no front matter.`]);
});

test("a spec with empty checks fails", () => {
  const text = `---
identifier: pay-1
team: payments
state: spec-drafted
checks: []
---

Why: none.
`;
  const problems = problemsFor(text);
  assert.deepEqual(problems.length, 1);
  assert.match(problems[0] ?? "", /^Fix: specs\/payments\/pay-1\.md /);
  assert.match(problems[0] ?? "", /checks/);
  assert.match(problems[0] ?? "", /non-empty/);
});

test("a spec identifier must equal the filename", () => {
  const text = specFile("payments", "pay-1.md", validCheck).replace("identifier: pay-1", "identifier: other-id");
  assert.deepEqual(problemsFor(text), ["Fix: specs/payments/pay-1.md identifier must equal pay-1."]);
});

test("a spec team must equal its folder", () => {
  const text = specFile("payments", "pay-1.md", validCheck).replace("team: payments", "team: orders");
  assert.deepEqual(problemsFor(text), ["Fix: specs/payments/pay-1.md team must equal payments."]);
});

test("a spec state must be one of config/transitions.yaml", () => {
  const schema = JSON.parse(readFileSync(join(root, "config/schema/spec.schema.json"), "utf8")) as {
    properties: { state: { enum: string[] } };
  };
  const transitions = parse(readFileSync(join(root, "config/transitions.yaml"), "utf8")) as { states: string[] };
  assert.deepEqual(schema.properties.state.enum, transitions.states);
  const text = specFile("payments", "pay-1.md", validCheck).replace("state: spec-drafted", "state: not-a-state");
  const problems = problemsFor(text);
  assert.equal(problems.length, 1);
  assert.match(problems[0] ?? "", /^Fix: specs\/payments\/pay-1\.md /);
  assert.match(problems[0] ?? "", /\$\.state: is not an allowed value/);
  assert.equal((problems[0] ?? "").includes("not-a-state"), false);
});

test("a screen check without a path fails", () => {
  const schema = JSON.parse(readFileSync(join(root, "config/schema/spec.schema.json"), "utf8")) as {
    additionalProperties: boolean;
    required: string[];
    properties: { checks: { minItems: number } };
    $defs: { check: { additionalProperties: boolean; required: string[] } };
  };
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ["identifier", "team", "state", "checks"]);
  assert.equal(schema.properties.checks.minItems, 1);
  assert.equal(schema.$defs.check.additionalProperties, false);
  assert.deepEqual(schema.$defs.check.required, ["number", "says", "test", "screen"]);
  const raw = JSON.stringify(schema);
  assert.match(raw, /"required":\["path","see"\]/);
  const missing = `---
identifier: pay-1
team: payments
state: spec-drafted
checks:
  - number: 1
    says: show the fare
    test: apps/payments/web/tests/fare.spec.ts
    screen: true
    see:
      - { text: fare }
---

Why: show the fare.
`;
  const problems = problemsFor(missing);
  assert.equal(problems.length, 1);
  assert.match(problems[0] ?? "", /^Fix: specs\/payments\/pay-1\.md /);
  assert.match(problems[0] ?? "", /'path' is a required property/);
  const present = missing.replace(
    "    screen: true\n",
    "    screen: true\n    path: /team/payments\n",
  );
  assert.deepEqual(problemsFor(present), []);
});

test("an evidence item without a ref fails", () => {
  const listed = `---
identifier: pay-1
team: payments
state: spec-drafted
checks:
  - number: 1
    says: show the fare
    test: apps/payments/web/tests/fare.spec.ts
    screen: false
evidence:
  - { kind: test, ref: apps/payments/web/tests/fare.spec.ts }
---

Why: show the fare.
`;
  assert.deepEqual(problemsFor(listed, "payments", "pay-1.md", [fareTest]), []);
  const missing = listed.replace(", ref: apps/payments/web/tests/fare.spec.ts", "");
  const problems = problemsFor(missing);
  assert.equal(problems.length, 1);
  assert.match(problems[0] ?? "", /^Fix: specs\/payments\/pay-1\.md /);
  assert.match(problems[0] ?? "", /'ref' is a required property/);
});

test("an evidence item with an empty ref fails", () => {
  const listed = `---
identifier: pay-1
team: payments
state: spec-drafted
checks:
  - number: 1
    says: show the fare
    test: apps/payments/web/tests/fare.spec.ts
    screen: false
evidence:
  - { kind: test, ref: apps/payments/web/tests/fare.spec.ts }
---

Why: show the fare.
`;
  assert.deepEqual(problemsFor(listed, "payments", "pay-1.md", [fareTest]), []);
  const empty = listed.replace("ref: apps/payments/web/tests/fare.spec.ts", 'ref: ""');
  const problems = problemsFor(empty, "payments", "pay-1.md", [fareTest]);
  assert.equal(problems.length, 1);
  assert.match(problems[0] ?? "", /^Fix: specs\/payments\/pay-1\.md /);
  assert.match(problems[0] ?? "", /should be non-empty/);
});

test("an evidence ref or screen path that is not a file fails", () => {
  const screen = "apps/payments/web/src/App.tsx";
  const files = [fareTest, screen];
  const listedFor = (kind: string) => `---
identifier: pay-1
team: payments
state: spec-drafted
checks:
  - number: 1
    says: show the fare
    test: apps/payments/web/tests/fare.spec.ts
    screen: true
    path: apps/payments/web/src/App.tsx
    see:
      - { text: fare }
evidence:
  - { kind: ${kind}, ref: apps/payments/web/tests/fare.spec.ts }
---

Why: show the fare.
`;
  const schema = JSON.parse(readFileSync(join(root, "config/schema/spec.schema.json"), "utf8")) as {
    $defs: { evidence: { properties: { kind: { enum: string[] } } } };
  };
  const kinds = schema.$defs.evidence.properties.kind.enum;
  for (const kind of ["file", "screenshot", "test", "trace"]) assert.ok(kinds.includes(kind));
  for (const kind of kinds) {
    const listed = listedFor(kind);
    assert.deepEqual(problemsFor(listed, "payments", "pay-1.md", files), [], kind);
    const missingRef = listed.replace(
      "ref: apps/payments/web/tests/fare.spec.ts",
      "ref: apps/payments/web/tests/missing.spec.ts",
    );
    const refProblems = problemsFor(missingRef, "payments", "pay-1.md", files);
    assert.equal(refProblems.length, 1, kind);
    assert.match(refProblems[0] ?? "", /^Fix: specs\/payments\/pay-1\.md /);
    assert.match(refProblems[0] ?? "", /evidence ref is not a file in the repo/);
    assert.equal((refProblems[0] ?? "").includes("missing.spec.ts"), false);
  }
  const missingPath = listedFor("test").replace(
    "path: apps/payments/web/src/App.tsx",
    "path: apps/payments/web/src/Missing.tsx",
  );
  const pathProblems = problemsFor(missingPath, "payments", "pay-1.md", files);
  assert.equal(pathProblems.length, 1);
  assert.match(pathProblems[0] ?? "", /^Fix: specs\/payments\/pay-1\.md /);
  assert.match(pathProblems[0] ?? "", /screen path is not a file in the repo/);
  assert.equal((pathProblems[0] ?? "").includes("Missing.tsx"), false);
});

test("an evidence list is kind and ref, and an unknown kind fails", () => {
  const listed = `${specFile("payments", "pay-1.md", validCheck).replace("---\n\nWhy:", `evidence:
  - { kind: test, ref: apps/payments/web/tests/fare.spec.ts }
---

Why:`)}`;
  assert.deepEqual(problemsFor(listed, "payments", "pay-1.md", [fareTest]), []);
  const unknown = listed.replace("kind: test", "kind: note");
  const problems = problemsFor(unknown, "payments", "pay-1.md", [fareTest]);
  assert.equal(problems.length, 1);
  assert.match(problems[0] ?? "", /^Fix: specs\/payments\/pay-1\.md /);
  assert.match(problems[0] ?? "", /\$\.evidence\[0\]\.kind: is not an allowed value/);
  assert.equal((problems[0] ?? "").includes("note"), false);
});

test("demo fixture specs pass", () => {
  const demoRel = "template/fixtures/demo/specs/payments/payments-20261217-02.md";
  const demo = readFileSync(join(root, demoRel), "utf8");
  const dir = createTempDir("trio-spec-demo-");
  try {
    const folder = join(dir, "template/fixtures/demo/specs/payments");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "payments-20261217-02.md"), demo);
    const evidence = "template/fixtures/demo/apps/payments/web/tests/payments.spec.ts";
    mkdirSync(join(dir, evidence, ".."), { recursive: true });
    writeFileSync(join(dir, evidence), "export {}\n");
    assert.deepEqual(specFrontMatterProblems(dir, root), []);
    writeFileSync(join(folder, "payments-20261217-02.md"), "Why: missing.\n");
    assert.deepEqual(specFrontMatterProblems(dir, root), [`Fix: ${demoRel} has no front matter.`]);
  } finally {
    deleteTempDir(dir);
  }
  assert.deepEqual(specFrontMatterProblems(root), []);
});

test("create-trio and trio add team write no failing spec", () => {
  const dir = createTempDir("trio-spec-app-");
  try {
    assert.equal(createApp(dir), 0);
    assert.equal(addTeam("payments", dir), 0);
    assert.deepEqual(specFrontMatterProblems(dir, root), []);
  } finally {
    deleteTempDir(dir);
  }
});

test("a planted bad spec fails trio check in a generated app", () => {
  const dir = createTempDir("trio-spec-check-");
  const link = join(dir, "node_modules/trio");
  const types = join(dir, "node_modules/@types/node");
  const built = spawnSync(process.execPath, [join(root, "scripts/build-dist.js")], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(built.status, 0, built.stderr);
  const env = { ...process.env };
  const schema = join(root, ".venv/bin/check-jsonschema");
  if (existsSync(schema)) env.TRIO_JSONSCHEMA_BIN = schema;
  const cli = join(root, "packages/cli/bin/trio.js");
  const runCheck = () =>
    spawnSync(process.execPath, [cli, "check", "--dir", dir], { encoding: "utf8", env });
  try {
    assert.equal(createApp(dir), 0);
    mkdirSync(join(dir, "node_modules/@types"), { recursive: true });
    symlinkSync(root, link, "dir");
    symlinkSync(join(root, "node_modules/@types/node"), types, "dir");
    for (const team of ["payments", "orders", "catalog"]) assert.equal(addTeam(team, dir), 0);
    writeFileSync(join(dir, "specs/payments/pay-1.md"), specFile("payments", "pay-1.md", validCheck));
    const good = runCheck();
    assert.equal(good.status, 0, `${good.stdout}\n${good.stderr}`);
    assert.match(good.stdout, /specs: ok/);
    assert.match(good.stdout, /check: ok/);
    writeFileSync(join(dir, "specs/payments/pay-1.md"), "Why: there is no yaml block.\n");
    const bad = runCheck();
    assert.notEqual(bad.status, 0);
    assert.match(`${bad.stdout}\n${bad.stderr}`, /Fix: specs\/payments\/pay-1\.md has no front matter\./);
  } finally {
    rmSync(link, { force: true });
    rmSync(types, { force: true });
    deleteTempDir(dir);
  }
});

test("a missing trace ref fails trio check in a generated app", () => {
  const dir = createTempDir("trio-spec-trace-");
  const link = join(dir, "node_modules/trio");
  const types = join(dir, "node_modules/@types/node");
  const built = spawnSync(process.execPath, [join(root, "scripts/build-dist.js")], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(built.status, 0, built.stderr);
  const env = { ...process.env };
  const schema = join(root, ".venv/bin/check-jsonschema");
  if (existsSync(schema)) env.TRIO_JSONSCHEMA_BIN = schema;
  const traceRef = "nope/missing.zip";
  const spec = specFile("payments", "pay-1.md", validCheck).replace(
    "---\n\nWhy:",
    `evidence:\n  - { kind: trace, ref: ${traceRef} }\n---\n\nWhy:`,
  );
  try {
    assert.equal(createApp(dir), 0);
    mkdirSync(join(dir, "node_modules/@types"), { recursive: true });
    symlinkSync(root, link, "dir");
    symlinkSync(join(root, "node_modules/@types/node"), types, "dir");
    assert.equal(addTeam("payments", dir), 0);
    writeFileSync(join(dir, "specs/payments/pay-1.md"), spec);
    const result = spawnSync(process.execPath, [join(root, "packages/cli/bin/trio.js"), "check", "--dir", dir], {
      encoding: "utf8",
      env,
    });
    const output = `${result.stdout}\n${result.stderr}`;
    assert.notEqual(result.status, 0, output);
    assert.match(output, /Fix: specs\/payments\/pay-1\.md evidence ref is not a file in the repo\./);
    assert.equal(output.includes(traceRef), false);
  } finally {
    rmSync(link, { force: true });
    rmSync(types, { force: true });
    deleteTempDir(dir);
  }
});

test("spec front matter is a shared gate step", () => {
  const commands = gateSteps.map((step) => [step.command, ...step.args].join(" ")).join("\n");
  assert.match(commands, /^node --experimental-strip-types platform\/gate\/src\/check-spec\.ts$/m);
});

type GeneratedCheck = {
  number: number;
  says: string;
  test: string;
  screen: boolean;
  path?: string;
  see?: Array<{ text: string }>;
};

type GeneratedSpec = {
  identifier: string;
  team: string;
  state: string;
  checks: GeneratedCheck[];
};

function withoutRequiredKey(doc: GeneratedSpec, key: string): Record<string, unknown> {
  const copy = structuredClone(doc);
  if (key === "identifier" || key === "team" || key === "state" || key === "checks") {
    const rest: Record<string, unknown> = { ...copy };
    delete rest[key];
    return rest;
  }
  const first = copy.checks[0];
  if (first === undefined) return { ...copy };
  const check: Record<string, unknown> = { ...first };
  delete check[key];
  return { ...copy, checks: [check] };
}

test("any valid generated spec passes and a spec with a required key removed fails", () => {
  const options = { seed: 20261216, numRuns: 100 };
  assert.equal(options.seed, 20261216);
  assert.ok(options.numRuns >= 100);
  const transitions = parse(readFileSync(join(root, "config/transitions.yaml"), "utf8")) as { states: string[] };
  const firstState = transitions.states[0];
  if (firstState === undefined) throw new Error("Fix: config/transitions.yaml has no states.");
  const letter = fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz");
  const word = fc.array(letter, { minLength: 1, maxLength: 8 }).map((chars) => chars.join(""));
  const check = fc
    .record({
      number: fc.integer({ min: 1, max: 20 }),
      says: word,
      test: fc.constant("apps/payments/web/tests/fare.spec.ts"),
      screen: fc.boolean(),
      see: word,
    })
    .map((item): GeneratedCheck => {
      if (!item.screen) {
        return { number: item.number, says: item.says, test: item.test, screen: false };
      }
      return {
        number: item.number,
        says: item.says,
        test: item.test,
        screen: true,
        path: "/team/item",
        see: [{ text: item.see }],
      };
    });
  const dir = createTempDir("trio-spec-prop-");
  try {
    fc.assert(
      fc.property(
        word,
        word,
        fc.constantFrom(firstState, ...transitions.states.slice(1)),
        check,
        fc.constantFrom("identifier", "team", "state", "checks", "number", "says", "test", "screen"),
        (team, stem, state, item, key) => {
          const identifier = `item-${stem}`;
          const rel = `specs/${team}/${identifier}.md`;
          const doc: GeneratedSpec = { identifier, team, state, checks: [item] };
          rmSync(join(dir, "specs"), { recursive: true, force: true });
          place(dir, team, `${identifier}.md`, `---\n${stringify(doc)}---\n\nWhy: generated.\n`);
          const valid = specFrontMatterProblems(dir, root);
          if (valid.length !== 0) return false;
          place(dir, team, `${identifier}.md`, `---\n${stringify(withoutRequiredKey(doc, key))}---\n\nWhy: generated.\n`);
          const invalid = specFrontMatterProblems(dir, root);
          return invalid.length > 0 && invalid.every((problem) => problem.startsWith("Fix:") && problem.includes(rel));
        },
      ),
      options,
    );
  } finally {
    deleteTempDir(dir);
  }
});

test("a spec error does not contain the planted value", () => {
  const options = { seed: 20261216, numRuns: 100 };
  assert.equal(options.seed, 20261216);
  assert.ok(options.numRuns >= 100);
  const alphabet = fc.constantFrom(..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789");
  const secret = fc.array(alphabet, { minLength: 20, maxLength: 24 }).map((chars) => `ghp_${chars.join("")}`);
  const spot = fc.constantFrom("state", "identifier", "team", "kind", "ref", "path", "extra");
  fc.assert(
    fc.property(secret, spot, (value, where) => {
      const doc: Record<string, unknown> = {
        identifier: "pay-1",
        team: "payments",
        state: "spec-drafted",
        checks: [{ number: 1, says: "show the fare", test: fareTest, screen: false }],
      };
      if (where === "state") doc.state = value;
      if (where === "identifier") doc.identifier = value;
      if (where === "team") doc.team = value;
      if (where === "kind") doc.evidence = [{ kind: value, ref: fareTest }];
      if (where === "ref") doc.evidence = [{ kind: "file", ref: value }];
      if (where === "path") {
        doc.checks = [
          { number: 1, says: "show the fare", test: fareTest, screen: true, path: value, see: [{ text: "fare" }] },
        ];
      }
      if (where === "extra") doc[value] = "planted";
      const problems = problemsFor(`---\n${stringify(doc)}---\n\nWhy: generated.\n`, "payments", "pay-1.md", [fareTest]);
      return problems.length > 0 && problems.every((problem) => problem.startsWith("Fix:") && !problem.includes(value));
    }),
    options,
  );
});

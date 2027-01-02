import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { proofProblems, writeProofRecord, readProofRecord } from "../src/delivery-proof.ts";
import { classifyGateFailure, premiseReport, repeatedApproach } from "../src/premise.ts";
import { createOpencodeDriver } from "../src/opencode-driver.ts";

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Buffer.alloc(120, 1)]);
const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, ...Buffer.alloc(120, 3)]);
const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, ...Buffer.alloc(120, 2)]);

function proofDir(): string {
  return mkdtempSync(join(tmpdir(), "trio-proof-"));
}

test("merge proof is refused when no proof exists for the commit", () => {
  const teamDir = proofDir();
  try {
    const problems = proofProblems({ teamDir, commit: "a".repeat(40), criteria: ["Home page shows the product"] });
    assert.equal(problems.length > 0, true);
    assert.match(problems.join(" "), /no proof/);
  } finally {
    rmSync(teamDir, { recursive: true, force: true });
  }
});

test("merge proof is refused when the proof belongs to another commit", () => {
  const teamDir = proofDir();
  const commit = "b".repeat(40);
  try {
    const dir = join(teamDir, "proof", commit);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "journey.webm"), webm);
    writeFileSync(join(dir, "ac1-desktop.png"), png);
    writeFileSync(join(dir, "ac1-390.png"), png);
    writeFileSync(join(dir, "ac1-trace.zip"), zip);
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({
        commit: "c".repeat(40),
        commits: {},
        criteria: ["Home page shows the product"],
        recording: "journey.webm",
        shots: [{ criterion: "Home page shows the product", journey: "tests/home.spec.ts", passed: true, desktop: "ac1-desktop.png", mobile: "ac1-390.png", trace: "ac1-trace.zip" }],
        files: {},
      }),
    );
    const problems = proofProblems({ teamDir, commit, criteria: ["Home page shows the product"] });
    assert.match(problems.join(" "), /not/);
  } finally {
    rmSync(teamDir, { recursive: true, force: true });
  }
});

test("merge proof passes when the recording and both screenshots match the commit", () => {
  const teamDir = proofDir();
  const commit = "d".repeat(40);
  try {
    const dir = join(teamDir, "proof", commit);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "journey.webm"), webm);
    writeFileSync(join(dir, "ac1-desktop.png"), png);
    writeFileSync(join(dir, "ac1-390.png"), png);
    writeFileSync(join(dir, "ac1-trace.zip"), zip);
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({
        commit,
        commits: {},
        criteria: ["Home page shows the product"],
        recording: "journey.webm",
        shots: [{ criterion: "Home page shows the product", journey: "tests/home.spec.ts", passed: true, desktop: "ac1-desktop.png", mobile: "ac1-390.png", trace: "ac1-trace.zip" }],
        files: {},
      }),
    );
    assert.deepEqual(proofProblems({ teamDir, commit, criteria: ["Home page shows the product"] }), []);
    writeProofRecord(teamDir, "task-1", { commit, criteria: ["Home page shows the product"] });
    assert.equal(readProofRecord(teamDir, "task-1")?.commit, commit);
  } finally {
    rmSync(teamDir, { recursive: true, force: true });
  }
});

test("merge proof is refused when the 390px screenshot is missing", () => {
  const teamDir = proofDir();
  const commit = "e".repeat(40);
  try {
    const dir = join(teamDir, "proof", commit);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "journey.webm"), webm);
    writeFileSync(join(dir, "ac1-desktop.png"), png);
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({
        commit,
        commits: {},
        criteria: ["Home page shows the product"],
        recording: "journey.webm",
        shots: [{ criterion: "Home page shows the product", journey: "tests/home.spec.ts", passed: true, desktop: "ac1-desktop.png", mobile: "ac1-390.png", trace: "ac1-trace.zip" }],
        files: {},
      }),
    );
    const problems = proofProblems({ teamDir, commit, criteria: ["Home page shows the product"] });
    assert.match(problems.join(" "), /390px/);
  } finally {
    rmSync(teamDir, { recursive: true, force: true });
  }
});

test("two attempts that fail the same gate stop and report the premise", async () => {
  let runs = 0;
  const driver = createOpencodeDriver(
    async () => {
      runs += 1;
      return { ok: true, output: "edited", timedOut: false };
    },
    () => "/usr/bin/opencode",
  );
  const failure = "Fix: apps/web/app/orders/nav.ts is outside team payments's owned paths (owned by orders).";
  const result = await driver.run({
    worktree: tmpdir(),
    system: "build",
    brief: "build",
    converse: async () => ({ text: "", toolCalls: [], stopReason: "" }),
    evaluateGates: async () => ({ ok: false, output: failure }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.attempts, 2);
  assert.equal(runs, 2);
  assert.match(result.lastFailure, /Premise:/);
  assert.match(result.lastFailure, /Alternatives:/);
  assert.match(result.notes.join("\n"), /Stopped after two attempts/);
});

test("a different gate failure on the second attempt does not stop the premise check early", async () => {
  let runs = 0;
  const driver = createOpencodeDriver(
    async () => {
      runs += 1;
      return { ok: true, output: "edited", timedOut: false };
    },
    () => "/usr/bin/opencode",
  );
  const failures = [
    "Fix: apps/web/app/orders/nav.ts is outside team payments's owned paths.",
    "Fix: automated tests failed.",
    "Fix: automated tests failed.",
  ];
  const result = await driver.run({
    worktree: tmpdir(),
    system: "build",
    brief: "build",
    converse: async () => ({ text: "", toolCalls: [], stopReason: "" }),
    evaluateGates: async (attempt) => ({ ok: false, output: failures[attempt - 1] ?? failures[2] ?? "" }),
  });
  assert.equal(result.attempts, 3);
  assert.equal(runs, 3);
  assert.match(result.lastFailure, /Premise:/);
});

test("recorded gate failures are classified", () => {
  assert.equal(classifyGateFailure("Fix: apps/web/app/orders/nav.ts is outside team payments's owned paths (owned by orders)."), "path-ownership");
  assert.equal(classifyGateFailure("Fix: automated tests failed."), "automated-tests");
  assert.equal(repeatedApproach({ failureClass: "path-ownership", signature: "same" }, { failureClass: "path-ownership", signature: "same" }), true);
  assert.equal(repeatedApproach({ failureClass: "path-ownership", signature: "same" }, { failureClass: "automated-tests", signature: "other" }), false);
  assert.match(premiseReport("path-ownership", "outside owned paths"), /Premise:/);
});

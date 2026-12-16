import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  diffModels,
  intendedDeadlocks,
  mermaidDiagram,
  tlcCommand,
  tlcVerdict,
  workItemDrift,
} from "../src/check-work-item.ts";
import { repoRoot } from "../src/repo-root.ts";

const root = repoRoot(import.meta.url);

const yaml = `version: 1
retry_limit: 2
states:
  - requested
  - cancelled
transitions:
  - { from: requested, to: cancelled, when: always }
`;

const matchingTla = String.raw`
---------------------------- MODULE WorkItem ----------------------------
States == {"requested","cancelled"}
Init == /\ st = "requested"
Go == st = "requested" /\ st' = "cancelled" /\ UNCHANGED vars
End == st \in {"cancelled"} /\ UNCHANGED vars
Next == Go \/ End
=============================================================================
`;

const matchingCfg = "CONSTANTS\n  MaxRetries = 2\n";

test("a TLA move outside the yaml list fails with a diff", () => {
  const tla = String.raw`
States == {"requested","cancelled","building"}
Init == /\ st = "requested"
Go == st = "requested" /\ st' = "building" /\ UNCHANGED vars
End == st \in {"cancelled"} /\ UNCHANGED vars
Next == Go \/ End
`;
  const diff = diffModels(yaml, tla, matchingCfg);
  assert.match(diff, /^-transition requested -> cancelled$/m);
  assert.match(diff, /^\+transition requested -> building$/m);
  assert.match(diff, /^\+state building$/m);
});

test("a terminal state that does not stutter fails with a diff", () => {
  const tla = String.raw`
States == {"requested","cancelled"}
Init == /\ st = "requested"
Go == st = "requested" /\ st' = "cancelled" /\ UNCHANGED vars
Next == Go
`;
  const diff = diffModels(yaml, tla, matchingCfg);
  assert.match(diff, /^-stutter cancelled$/m);
});

test("a different retry limit fails with a diff", () => {
  const diff = diffModels(yaml, matchingTla, "CONSTANTS\n  MaxRetries = 3\n");
  assert.match(diff, /^-retry 2$/m);
  assert.match(diff, /^\+retry 3$/m);
});

test("disabling deadlock checks is rejected", () => {
  assert.throws(
    () => diffModels(yaml, matchingTla, "CHECK_DEADLOCK FALSE\n  MaxRetries = 2\n"),
    /CHECK_DEADLOCK/,
  );
});

test("the generated chart lists the yaml moves", () => {
  const diagram = mermaidDiagram(yaml);
  assert.match(diagram, /stateDiagram-v2/);
  assert.match(diagram, /\[\*\] --> Requested/);
  assert.match(diagram, /Requested --> Cancelled: always/);
  assert.match(diagram, /Cancelled --> \[\*\]/);
  const real = mermaidDiagram(readFileSync(join(root, "config/transitions.yaml"), "utf8"));
  const moves = real.split("\n").filter((line) => line.includes("-->") && !line.includes("[*]"));
  assert.equal(moves.length, 24);
});

test("a hand-edited statechart fails with a diff", () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-chart-"));
  try {
    mkdirSync(join(dir, "config"), { recursive: true });
    mkdirSync(join(dir, "specs/platform/model"), { recursive: true });
    writeFileSync(join(dir, "config/transitions.yaml"), yaml);
    writeFileSync(join(dir, "specs/platform/model/WorkItem.tla"), matchingTla);
    writeFileSync(join(dir, "specs/platform/model/WorkItem.cfg"), matchingCfg);
    const diagram = mermaidDiagram(yaml);
    const page = `\`\`\`mermaid\n${diagram}\`\`\`\n`;
    writeFileSync(join(dir, "specs/platform/2026-12-16-prototype-design.md"), page);
    writeFileSync(join(dir, "README.md"), page);
    assert.equal(workItemDrift(dir), "");
    writeFileSync(join(dir, "README.md"), page.replace(": always", ": never"));
    const drift = workItemDrift(dir);
    assert.match(drift, /README\.md/);
    assert.match(drift, /always/);
    assert.match(drift, /never/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the repository copies list the same states and transitions", () => {
  assert.equal(workItemDrift(root), "");
});

test("an undeclared deadlock fails and a named one does not", () => {
  const output = `Error: Deadlock reached.
Error: The behavior up to this point is:
State 1: <Initial predicate>
/\\ st = "requested"
State 2: <Cancel>
/\\ st = "cancelled"
`;
  assert.match(tlcVerdict(output, 11, []) ?? "", /deadlock in cancelled/);
  assert.match(tlcVerdict(output, 11, []) ?? "", /INTENDED_DEADLOCK/);
  assert.equal(tlcVerdict(output, 11, ["cancelled"]), undefined);
  assert.match(tlcVerdict("Error: Invariant BuildNeedsApproval is violated.\n", 12, ["cancelled"]) ?? "", /violation/);
});

test("a clean TLC run is accepted and a timeout is not", () => {
  const clean = "Model checking completed. No error has been found.\n140 states generated, 71 distinct states found, 0 states left on queue.\n";
  assert.equal(tlcVerdict(clean, 0, []), undefined);
  assert.match(tlcVerdict("still running", 124, []) ?? "", /120 seconds/);
  assert.match(tlcVerdict("Model checking completed. No error has been found.\n0 distinct states found.\n", 0, []) ?? "", /distinct states/);
});

test("TLC stays capped and still checks deadlocks", () => {
  const command = tlcCommand("/cache/tla2tools.jar", "/tmp/trio-tlc");
  assert.equal(command.command, "timeout");
  assert.deepEqual(command.args.slice(0, 4), ["-k", "10", "120", "nice"]);
  assert.equal(command.args.includes("-deadlock"), false);
  assert.equal(command.args.includes("-workers"), true);
  assert.equal(command.args[command.args.indexOf("-workers") + 1], "1");
});

test("intended deadlocks are the named states and none means no exemption", () => {
  assert.deepEqual(intendedDeadlocks("\\* INTENDED_DEADLOCK none\n"), []);
  assert.deepEqual(intendedDeadlocks("\\* INTENDED_DEADLOCK cancelled\n"), ["cancelled"]);
});

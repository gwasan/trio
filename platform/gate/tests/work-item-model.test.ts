import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";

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

const matchingSpike = `export const STATES = [
  "Requested",
  "Cancelled",
] as const;

export const TRANSITIONS: Record<WorkState, readonly WorkState[]> = {
  Requested: ["Cancelled"],
  Cancelled: [],
};
`;

const matchingRuntime = `export const states = [
  "requested",
  "cancelled",
] as const;

export const defaultRetryLimit = 2;

export const moveRules = [
  { from: "requested", to: "cancelled", when: "always" },
] as const satisfies readonly RuleShape[];
`;

function writeMachines(dir: string, spike: string, runtime: string): void {
  mkdirSync(join(dir, "spikes/runtime/src"), { recursive: true });
  mkdirSync(join(dir, "platform/agent-runtime/src"), { recursive: true });
  writeFileSync(join(dir, "spikes/runtime/src/state-machine.ts"), spike);
  writeFileSync(join(dir, "platform/agent-runtime/src/state-machine.ts"), runtime);
}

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
  const dir = createTempDir("trio-chart-");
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
    writeMachines(dir, matchingSpike, matchingRuntime);
    assert.equal(workItemDrift(dir), "");
    writeFileSync(join(dir, "README.md"), page.replace(": always", ": never"));
    const drift = workItemDrift(dir);
    assert.match(drift, /README\.md/);
    assert.match(drift, /always/);
    assert.match(drift, /never/);
  } finally {
    deleteTempDir(dir);
  }
});

test("the repository copies list the same states and transitions", () => {
  assert.equal(workItemDrift(root), "");
});

test("a runtime move outside the yaml list fails with a diff", () => {
  const dir = createTempDir("trio-runtime-");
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
    writeMachines(dir, matchingSpike, matchingRuntime);
    assert.equal(workItemDrift(dir), "");
    writeMachines(dir, matchingSpike.replace('Requested: ["Cancelled"]', 'Requested: ["Cancelled", "Building"]'), matchingRuntime);
    const drift = workItemDrift(dir);
    assert.match(drift, /spikes\/runtime\/src\/state-machine\.ts/);
    assert.match(drift, /\+transition requested -> building/);
  } finally {
    deleteTempDir(dir);
  }
});

test("a runtime condition or retry limit outside the yaml list fails with a diff", () => {
  const dir = createTempDir("trio-runtime-when-");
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
    writeMachines(dir, matchingSpike, matchingRuntime.replace('when: "always"', 'when: "owner-no"'));
    const drift = workItemDrift(dir);
    assert.match(drift, /platform\/agent-runtime\/src\/state-machine\.ts/);
    assert.match(drift, /-transition requested -> cancelled always/);
    assert.match(drift, /\+transition requested -> cancelled owner-no/);
    writeMachines(dir, matchingSpike, matchingRuntime.replace("defaultRetryLimit = 2", "defaultRetryLimit = 3"));
    const retry = workItemDrift(dir);
    assert.match(retry, /-retry 2/);
    assert.match(retry, /\+retry 3/);
  } finally {
    deleteTempDir(dir);
  }
});

test("the local gate runs TLC the same way CI does", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: { gate: string } };
  const workflow = readFileSync(join(root, ".github/workflows/gate.yml"), "utf8");
  assert.match(pkg.scripts.gate, /check-work-item\.ts --tlc/);
  assert.match(workflow, /check-work-item\.ts --tlc/);
  const permissions = workflow.match(/permissions:\n(?:[ \t]+.+\n)+/)?.[0] ?? "";
  assert.doesNotMatch(permissions, /actions:\s*write/);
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

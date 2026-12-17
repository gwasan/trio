import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

import {
  IllegalMoveError,
  STATES,
  move,
  transitionCount,
  tryMove,
  type Trigger,
  type WorkItem,
  type WorkState,
} from "../src/state-machine.js";

function pascalState(name: string): string {
  return name
    .split("-")
    .map((part) => (part.length === 0 ? "" : part.charAt(0).toUpperCase() + part.slice(1)))
    .join("");
}

function transitionsFile(): { states: string[]; moves: Set<string> } {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let hop = 0; hop < 8; hop += 1) {
    const candidate = path.join(dir, "config", "transitions.yaml");
    if (existsSync(candidate) && existsSync(path.join(dir, "pnpm-workspace.yaml"))) {
      const document = parse(readFileSync(candidate, "utf8")) as { states?: unknown; transitions?: unknown };
      if (!Array.isArray(document.states) || !Array.isArray(document.transitions)) {
        throw new Error("config/transitions.yaml needs a states list and a transitions list");
      }
      const states = document.states.map((state) => {
        if (typeof state !== "string" || state === "") throw new Error("each state must be a non-empty string");
        return pascalState(state);
      });
      const moves = new Set<string>();
      for (const entry of document.transitions) {
        if (typeof entry !== "object" || entry === null) throw new Error("each transition must be a mapping");
        const from = "from" in entry ? entry.from : undefined;
        const to = "to" in entry ? entry.to : undefined;
        if (typeof from !== "string" || typeof to !== "string") throw new Error("each transition needs from and to");
        moves.add(`${pascalState(from)}->${pascalState(to)}`);
      }
      return { states, moves };
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("config/transitions.yaml was not found from the state-machine test");
}

function item(state: WorkState, retryCount = 0): WorkItem {
  return {
    identifier: "payments-20261216-01",
    team: "payments",
    name: "refund",
    state,
    retryCount,
    stalled: false,
    why: "Refuse a refund over the paid amount",
    checks: [{ number: 1, says: "A refund over the paid amount is refused", test: "apps/payments/api/tests/check-1.test.ts" }],
    checksLocked: state !== "Requested" && state !== "SpecDrafted" && state !== "WaitingOwnerYes",
  };
}

describe("work state machine", () => {
  test("uses the states and moves in config/transitions.yaml", () => {
    const listed = transitionsFile();
    assert.deepEqual([...STATES], listed.states);
    assert.equal(transitionCount(), listed.moves.size);
    let allowed = 0;
    for (const from of STATES) {
      for (const to of STATES) {
        const ok = tryMove(from, to);
        if (ok) allowed += 1;
        assert.equal(ok, listed.moves.has(`${from}->${to}`), `${from} -> ${to}`);
      }
    }
    assert.equal(allowed, listed.moves.size);
  });

  test("refuses a move that is not in the table and leaves the item unchanged", () => {
    const current = item("Requested");
    assert.throws(() => move(current, "gate_pass", 2), IllegalMoveError);
    assert.equal(current.state, "Requested");
    assert.equal(current.retryCount, 0);
  });

  test("retry limit 2 sends the third failure to Escalated and send-back resets the counter", () => {
    let current = item("GateChecks", 0);
    current = move(current, "gate_fail", 2);
    assert.equal(current.state, "Building");
    assert.equal(current.retryCount, 1);
    current = move(current, "open_build_pr", 2);
    current = move(current, "gate_fail", 2);
    assert.equal(current.state, "Building");
    assert.equal(current.retryCount, 2);
    current = move(current, "open_build_pr", 2);
    current = move(current, "gate_fail", 2);
    assert.equal(current.state, "Escalated");
    assert.equal(current.retryCount, 2);
    current = move(current, "send_back", 2);
    assert.equal(current.state, "Building");
    assert.equal(current.retryCount, 0);
  });

  test("owner no at deploy does not increment, and a failed production check escalates without a retry", () => {
    let current = item("WaitingDeployYes", 1);
    current = move(current, "owner_no_deploy", 2);
    assert.equal(current.state, "Building");
    assert.equal(current.retryCount, 1);
    current = move(current, "open_build_pr", 2);
    current = move(current, "gate_pass", 2);
    current = move(current, "tester_pass", 2);
    current = move(current, "owner_yes_deploy", 2);
    current = move(current, "production_fail", 2);
    assert.equal(current.state, "Escalated");
    assert.equal(current.retryCount, 1);
    assert.throws(() => move(current, "production_pass", 2), IllegalMoveError);
  });

  test("approval locks the acceptance checks, and cancel is refused once deployed", () => {
    let current = item("WaitingOwnerYes", 0);
    current = move(current, "owner_yes_spec", 2);
    assert.equal(current.checksLocked, true);
    assert.equal(current.state, "Building");
    const deployed = move(move(move(move(current, "open_build_pr", 2), "gate_pass", 2), "tester_pass", 2), "owner_yes_deploy", 2);
    assert.equal(deployed.state, "Deployed");
    assert.throws(() => move(deployed, "cancel", 2), IllegalMoveError);
    const verified = move(deployed, "production_pass", 2);
    assert.equal(verified.state, "Verified");
    assert.throws(() => move(verified, "cancel", 2), IllegalMoveError);
  });

  test("rejects a retry limit outside 0 to 3", () => {
    assert.throws(() => move(item("Requested"), "draft_spec", 4), /0 to 3/);
    const cancelled = move(item("Requested"), "cancel", 0);
    assert.equal(cancelled.state, "Cancelled");
  });

  test("send-back is refused outside Escalated and does not reset the counter", () => {
    const current = item("GateChecks", 2);
    assert.throws(() => move(current, "send_back", 2), IllegalMoveError);
    assert.equal(current.state, "GateChecks");
    assert.equal(current.retryCount, 2);
  });

  test("every trigger is legal only from the states the table names", () => {
    const triggers: Trigger[] = [
      "draft_spec",
      "submit_spec",
      "owner_yes_spec",
      "owner_no_spec",
      "open_build_pr",
      "gate_pass",
      "gate_fail",
      "tester_pass",
      "tester_fail",
      "owner_yes_deploy",
      "owner_no_deploy",
      "production_pass",
      "production_fail",
      "send_back",
      "cancel",
    ];
    const legal: Record<Trigger, readonly WorkState[]> = {
      draft_spec: ["Requested"],
      submit_spec: ["SpecDrafted"],
      owner_yes_spec: ["WaitingOwnerYes"],
      owner_no_spec: ["WaitingOwnerYes"],
      open_build_pr: ["Building"],
      gate_pass: ["GateChecks"],
      gate_fail: ["GateChecks"],
      tester_pass: ["Testing"],
      tester_fail: ["Testing"],
      owner_yes_deploy: ["WaitingDeployYes"],
      owner_no_deploy: ["WaitingDeployYes"],
      production_pass: ["Deployed"],
      production_fail: ["Deployed"],
      send_back: ["Escalated"],
      cancel: [
        "Requested",
        "SpecDrafted",
        "WaitingOwnerYes",
        "Building",
        "GateChecks",
        "Testing",
        "WaitingDeployYes",
        "Escalated",
      ],
    };
    for (const trigger of triggers) {
      assert.ok(legal[trigger].length >= 1, trigger);
      for (const state of STATES) {
        for (const retry of [0, 2]) {
          const current = item(state, retry);
          if (legal[trigger].includes(state)) {
            const next = move(current, trigger, 2);
            assert.equal(current.state, state);
            assert.equal(current.retryCount, retry);
            assert.equal(tryMove(state, next.state), true, `${state} ${trigger}`);
          } else {
            assert.throws(
              () => move(current, trigger, 2),
              IllegalMoveError,
              `${state} + ${trigger} at retry ${retry} is not in the table`,
            );
            assert.equal(current.state, state);
            assert.equal(current.retryCount, retry);
          }
        }
      }
    }
  });
});

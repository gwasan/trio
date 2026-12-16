import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  applyMove,
  defaultRetryLimit,
  IllegalTransitionError,
  moveRules,
  states,
  TransitionConditionError,
  type State,
  type WorkItem,
} from "../src/state-machine.ts";

function transitionsFile(): { retry: number; states: string[]; moves: { from: string; to: string; when: string }[] } {
  const text = readFileSync(new URL("../../../config/transitions.yaml", import.meta.url), "utf8");
  const retryRaw = /^retry_limit:\s*(\d+)\s*$/m.exec(text)?.[1];
  if (retryRaw === undefined) throw new Error("config/transitions.yaml needs retry_limit");
  const statesBlock = text.split("transitions:")[0] ?? "";
  const names = [...statesBlock.matchAll(/^ {2}- ([a-z0-9-]+)\s*$/gm)].map((match) => match[1]);
  const moves = [...text.matchAll(/\{ from: ([a-z0-9-]+), to: ([a-z0-9-]+), when: ([a-z0-9-]+) \}/g)].map((match) => {
    const from = match[1];
    const to = match[2];
    const when = match[3];
    if (from === undefined || to === undefined || when === undefined) throw new Error("transition is incomplete");
    return { from, to, when };
  });
  return { retry: Number(retryRaw), states: names.filter((name): name is string => name !== undefined), moves };
}

function item(state: State, retries: number): WorkItem {
  return {
    identifier: "payments-test",
    team: "payments",
    state,
    retries,
    stalled: false,
  };
}

test("the machine has the states, moves, and retry limit in config/transitions.yaml", () => {
  const listed = transitionsFile();
  assert.deepEqual([...states], listed.states);
  assert.equal(new Set(states).size, listed.states.length);
  assert.deepEqual(
    moveRules.map((rule) => ({ from: rule.from, to: rule.to, when: rule.when })),
    listed.moves,
  );
  assert.equal(defaultRetryLimit, listed.retry);
});

test("verified and cancelled are the only states with no outgoing move", () => {
  const outgoing = new Set<string>(moveRules.map((rule) => rule.from));
  assert.deepEqual(
    states.filter((state) => !outgoing.has(state)),
    ["verified", "cancelled"],
  );
});

test("every pair of states is allowed only when it is one of the 24 moves", () => {
  const allowed = new Map(moveRules.map((rule) => [`${rule.from}->${rule.to}`, rule]));
  let allowedSuccesses = 0;

  for (const from of states) {
    for (const to of states) {
      const rule = allowed.get(`${from}->${to}`);
      if (rule === undefined) {
        assert.throws(() => applyMove(item(from, 0), to), IllegalTransitionError);
        assert.throws(() => applyMove(item(from, defaultRetryLimit), to), IllegalTransitionError);
        continue;
      }

      if (rule.when === "retries-left") {
        const next = applyMove(item(from, 0), to);
        assert.equal(next.state, to);
        assert.equal(next.retries, 1);
        assert.throws(() => applyMove(item(from, defaultRetryLimit), to), TransitionConditionError);
        allowedSuccesses += 1;
        continue;
      }

      if (rule.when === "retry-limit-reached") {
        const next = applyMove(item(from, defaultRetryLimit), to);
        assert.equal(next.state, "escalated");
        assert.equal(next.retries, defaultRetryLimit);
        assert.throws(() => applyMove(item(from, 0), to), TransitionConditionError);
        allowedSuccesses += 1;
        continue;
      }

      if (rule.when === "reset-retries") {
        const next = applyMove(item(from, defaultRetryLimit), to);
        assert.equal(next.state, "building");
        assert.equal(next.retries, 0);
        allowedSuccesses += 1;
        continue;
      }

      const next = applyMove(item(from, 1), to);
      assert.equal(next.state, to);
      assert.equal(next.retries, 1);
      allowedSuccesses += 1;
    }
  }

  assert.equal(allowedSuccesses, 24);
});

test("a gate or tester failure increments the counter until the limit, then escalates", () => {
  const first = applyMove(item("gate-checks", 0), "building");
  assert.equal(first.retries, 1);
  const second = applyMove({ ...first, state: "gate-checks" }, "building");
  assert.equal(second.state, "building");
  assert.equal(second.retries, 2);
  const blocked = { ...second, state: "testing" as const };
  assert.throws(() => applyMove(blocked, "building"), /escalated/);
  const escalated = applyMove(blocked, "escalated");
  assert.equal(escalated.state, "escalated");
  assert.equal(escalated.retries, 2);
});

test("the owner saying no at deploy does not add to the counter", () => {
  const next = applyMove(item("waiting-deploy-yes", 2), "building");
  assert.equal(next.state, "building");
  assert.equal(next.retries, 2);
});

test("a failed production check escalates without a retry", () => {
  const next = applyMove(item("deployed", 0), "escalated");
  assert.equal(next.state, "escalated");
  assert.equal(next.retries, 0);
});

test("sending an item back from escalated resets the counter", () => {
  const next = applyMove(item("escalated", 2), "building");
  assert.equal(next.state, "building");
  assert.equal(next.retries, 0);
  assert.equal(next.stalled, false);
});

test("a retry limit outside 0 to 3 is refused", () => {
  assert.throws(() => applyMove(item("requested", 0), "cancelled", -1), TransitionConditionError);
  assert.throws(() => applyMove(item("requested", 0), "cancelled", 4), TransitionConditionError);
  const next = applyMove(item("gate-checks", 0), "escalated", 0);
  assert.equal(next.state, "escalated");
  assert.throws(() => applyMove(item("gate-checks", 0), "building", 0), TransitionConditionError);
});

test("illegal transition errors name the fix", () => {
  assert.throws(
    () => applyMove(item("verified", 0), "building"),
    (error: unknown) => {
      assert.ok(error instanceof IllegalTransitionError);
      assert.match(error.message, /Fix: use only a move listed/);
      return true;
    },
  );
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { parse } from "yaml";

import { gateSteps } from "../../../packages/cli/src/gate-steps.ts";
import { branchRunProblems, isCloudAgentBranch, readAgentRuns } from "../src/check-agent-runs.ts";
import { repoRoot } from "../src/repo-root.ts";

const root = repoRoot(import.meta.url);
const script = join(root, "platform/gate/src/check-agent-runs.ts");
const branch = "v9.9.9-cloud-1";
const agentId = "bc-00000000-0000-4000-8000-000000000001";
const otherAgent = "bc-00000000-0000-4000-8000-000000000002";
const refusal = "This model is not available on the current plan.";

function record(changes: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    agentId,
    branch,
    issues: [1],
    event: "launch",
    model: "claude-opus-5-6",
    effort: "high",
    startedAt: "2027-01-01T10:00:00+11:00",
    startedBy: "operator",
    refusal: null,
    ...changes,
  };
}

function problems(...records: ReadonlyArray<Record<string, unknown>>): string[] {
  const read = readAgentRuns(records.map((item) => JSON.stringify(item)).join("\n") + "\n");
  assert.deepEqual(read.problems, []);
  return branchRunProblems(read.runs, branch);
}

function run(args: readonly string[], extra: NodeJS.ProcessEnv = {}): { status: number | null; output: string } {
  const env = { ...process.env };
  delete env.HEAD_REF;
  delete env.GITHUB_HEAD_REF;
  const result = spawnSync(process.execPath, ["--experimental-strip-types", script, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...env, ...extra },
  });
  return { status: result.status, output: String(result.stdout ?? "") + String(result.stderr ?? "") };
}

test("only version branches with the cloud marker need a run record", () => {
  for (const name of ["v0.5.11-cloud", "v0.5.11-cloud-309", "v1-cloud"]) assert.equal(isCloudAgentBranch(name), true, name);
  for (const name of ["main", "v0.5.11", "v0.5.11-wip", "feature/v1-cloud", "HEAD"]) assert.equal(isCloudAgentBranch(name), false, name);
});

test("a branch passes when its latest run used an allowed model", () => {
  assert.deepEqual(problems(record()), []);
  assert.deepEqual(problems(record({ model: "grok-5" })), []);
  assert.deepEqual(problems(record({ branch: ["v9.9.9-cloud", branch] })), []);
  assert.deepEqual(problems(record({ model: "grok-4.7" }), record({ event: "switch" })), []);
});

test("a branch fails with no run record or when its latest run used another model", () => {
  assert.match(problems(record({ branch: "v9.9.9-cloud" })).join("\n"), /has no run record/);
  assert.match(problems(record({ refusal })).join("\n"), /has no run record/);
  assert.match(problems(record({ model: "grok-4.7" })).join("\n"), /line 1\) used grok-4\.7/);
  assert.match(problems(record(), record({ event: "follow-up", model: "grok-4.7" })).join("\n"), /line 2\) used grok-4\.7/);
  assert.match(problems(record(), record({ event: "follow-up", model: "unknown" })).join("\n"), /line 2\) used unknown/);
});

test("another model passes only with an Opus refusal for both the launch and the switch", () => {
  const launchRefused = record({ agentId: null, refusal });
  const fallback = record({ model: "grok-4.7" });
  const switchRefused = record({ event: "switch", refusal });
  const next = record({ event: "follow-up", model: "grok-4.7" });
  assert.deepEqual(problems(launchRefused, fallback, switchRefused, next), []);
  const refused: ReadonlyArray<ReadonlyArray<Record<string, unknown>>> = [
    [launchRefused, fallback],
    [fallback, switchRefused, next],
    [launchRefused, fallback, record({ event: "switch", refusal, agentId: otherAgent }), next],
    [launchRefused, fallback, record({ event: "switch", refusal, model: "grok-5" }), next],
    [record({ agentId: null, refusal, model: "grok-5" }), fallback, switchRefused, next],
    [record({ agentId: null, refusal, branch: "unknown" }), fallback, switchRefused, next],
    [record({ agentId: otherAgent, refusal }), fallback, switchRefused, next],
  ];
  for (const records of refused) assert.match(problems(...records).join("\n"), /used grok-4\.7/, JSON.stringify(records));
});

test("the validator refuses malformed records", () => {
  const cases: ReadonlyArray<readonly [string, RegExp]> = [
    ["", /has no run records/],
    ["{not json", /line 1 is not valid JSON/],
    [JSON.stringify(record({ startedAt: "2027-01-01T10:00:00" })), /line 1 .*startedAt/],
    [JSON.stringify(record({ startedAt: "2027-13-01T10:00:00+11:00" })), /line 1 .*startedAt/],
    [JSON.stringify(record({ agentId: null })), /line 1 .*refusal/],
    [JSON.stringify(record({ refusal: "unknown" })), /line 1 .*refusal/],
    [JSON.stringify(record({ refusal: "A steer only adds context to the running turn and cannot change the model." })), /line 1 .*refusal/],
    [JSON.stringify(record({ extra: true })), /line 1 /],
    [
      JSON.stringify(record()) + "\n" + JSON.stringify(record({ startedAt: "2027-01-01T09:59:00+11:00" })),
      /line 2 starts before an earlier record/,
    ],
  ];
  for (const [text, expected] of cases) assert.match(readAgentRuns(text).problems.join("\n"), expected, text);
  for (const key of ["agentId", "branch", "issues", "event", "model", "effort", "startedAt", "startedBy", "refusal"]) {
    const item = record();
    delete item[key];
    assert.match(readAgentRuns(JSON.stringify(item)).problems.join("\n"), new RegExp(key));
  }
});

test("the recorded grok-4.7 runs fail on real history and the later Opus run passes", () => {
  for (const name of ["v0.5.11-cloud", "v0.5.11-cloud-298", "v0.5.11-cloud-300", "v0.5.11-cloud-305"]) {
    const ran = run(["--branch", name, "--as-of", "2027-01-01T14:25:00+11:00"]);
    assert.equal(ran.status, 1, ran.output);
    assert.match(ran.output, /used grok-4\.7/);
  }
  const unknown = run(["--branch", "v0.5.11-cloud-298", "--as-of", "2027-01-01T14:45:00+11:00"]);
  assert.equal(unknown.status, 1, unknown.output);
  assert.match(unknown.output, /used unknown/);
  const passed = run(["--branch", "v0.5.11-cloud", "--as-of", "2027-01-01T14:45:00+11:00"]);
  assert.equal(passed.status, 0, passed.output);
  assert.match(passed.output, /agent-runs: ok/);
});

test("the command reads the pull request branch and fails closed on bad input", () => {
  const missing = run([], { HEAD_REF: "v0.0.0-cloud-none" });
  assert.equal(missing.status, 1, missing.output);
  assert.match(missing.output, /v0\.0\.0-cloud-none has no run record/);
  const other = run([], { HEAD_REF: "main" });
  assert.equal(other.status, 0, other.output);
  assert.match(other.output, /main is not a cloud-agent branch/);
  for (const args of [["--branch"], ["--as-of", "yesterday"], ["--other"]]) assert.equal(run(args).status, 1, args.join(" "));
});

test("the local gate and the one attribution job both run the check", () => {
  assert.equal(
    gateSteps.some((step) => step.name === "agent-runs" && step.args.includes("platform/gate/src/check-agent-runs.ts")),
    true,
  );
  const workflow = parse(readFileSync(join(root, ".github/workflows/attribution.yml"), "utf8")) as {
    jobs: Record<string, { strategy?: unknown; steps: Array<{ uses?: string; run?: string; env?: Record<string, string> }> }>;
  };
  assert.deepEqual(Object.keys(workflow.jobs), ["attribution"]);
  const job = workflow.jobs.attribution;
  assert.equal(job?.strategy, undefined);
  const step = job?.steps.find((item) => item.run?.includes("platform/gate/src/check-agent-runs.ts"));
  assert.equal(step?.env?.HEAD_REF, "${{ github.head_ref }}");
  for (const item of job?.steps ?? []) if (item.uses !== undefined) assert.match(item.uses, /@[0-9a-f]{40}$/);
});

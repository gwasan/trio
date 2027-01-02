import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { parse } from "yaml";

import { gateSteps } from "../../../packages/cli/src/gate-steps.ts";
import { commitRunProblems, isCloudAgentBranch, readAgentRuns, type RecordedRun } from "../src/check-agent-runs.ts";
import { commitsInRange } from "../src/check-attribution.ts";
import { repoRoot } from "../src/repo-root.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";

const root = repoRoot(import.meta.url);
const script = join(root, "platform/gate/src/check-agent-runs.ts");
const branch = "v9.9.9-cloud-1";
const agentId = "bc-00000000-0000-4000-8000-000000000001";
const otherAgent = "bc-00000000-0000-4000-8000-000000000002";
const refusal = "This model is not available on the current plan.";
const release = "bdbe463d0cf3d3c0ed58e34b7db0b044fd84443d";
const firstGrok = "f27f6bf14068e4d13a7ac41ee4f672c595fc423e";
const secondGrok = "f6a5cddfffa5b2bd70754c3b57f9a9945130f5df";
const firstHead = "4b61d5b969c3faa3dcfebfae7e4f60b5a7988fc3";

type Item = Readonly<Record<string, unknown>>;

function at(minute: number): string {
  return `2027-01-01T10:${String(minute).padStart(2, "0")}:00+11:00`;
}

function record(changes: Item = {}): Record<string, unknown> {
  return {
    agentId,
    branch,
    issues: [1],
    event: "follow-up",
    model: "claude-opus-5-6",
    effort: "high",
    startedAt: "2027-01-01T10:00:00+11:00",
    startedBy: "operator",
    refusal: null,
    commits: [],
    ...changes,
  };
}

function adopt(shas: readonly string[], changes: Item = {}): Record<string, unknown> {
  return record({
    event: "adopt",
    adopts: shas,
    verdicts: Object.fromEntries(shas.map((sha) => [sha, "Reviewed and correct."])),
    ...changes,
  });
}

function runsOf(records: readonly Item[]): RecordedRun[] {
  const read = readAgentRuns(records.map((item) => JSON.stringify(item)).join("\n") + "\n");
  assert.deepEqual(read.problems, []);
  return read.runs;
}

function git(dir: string, args: readonly string[]): string {
  const identity = ["-c", "user.name=Writer", "-c", "user.email=writer@example.com", "-c", "commit.gpgsign=false"];
  const result = spawnSync("git", ["-C", dir, ...identity, ...args], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function withCommits(files: readonly string[], check: (dir: string, shas: string[]) => void): void {
  const dir = createTempDir("trio-agent-runs-");
  try {
    git(dir, ["init", "-q", "-b", "main"]);
    const shas = files.map((file, index) => {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), `${index}\n`);
      git(dir, ["add", "."]);
      git(dir, ["commit", "-q", "-m", file]);
      return git(dir, ["rev-parse", "HEAD"]);
    });
    check(dir, shas);
  } finally {
    deleteTempDir(dir);
  }
}

function run(args: readonly string[], extra: NodeJS.ProcessEnv = {}): { status: number | null; output: string } {
  const env = { ...process.env };
  for (const key of ["HEAD_REF", "GITHUB_HEAD_REF", "BASE_SHA", "HEAD_SHA"]) delete env[key];
  const result = spawnSync(process.execPath, ["--experimental-strip-types", script, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...env, ...extra },
  });
  return { status: result.status, output: String(result.stdout ?? "") + String(result.stderr ?? "") };
}

test("only version branches with the cloud marker need run records", () => {
  for (const name of ["v0.5.11-cloud", "v0.5.11-cloud-309", "v1-cloud"]) assert.equal(isCloudAgentBranch(name), true, name);
  for (const name of ["main", "v0.5.11", "v0.5.11-wip", "feature/v1-cloud", "HEAD"]) assert.equal(isCloudAgentBranch(name), false, name);
});

test("every code commit must trace to a run on an allowed model", () => {
  withCommits(["one.ts", "two.ts"], (dir, [one = "", two = ""]) => {
    const problems = (...records: Item[]): string => commitRunProblems(dir, runsOf(records), [one, two]).join("\n");
    assert.equal(problems(record({ commits: [one, two] })), "");
    assert.equal(problems(record({ commits: [one] }), record({ model: "grok-5", commits: [two] })), "");
    const untraced = problems(record({ commits: [one] }));
    assert.match(untraced, new RegExp(`^Fix: commit ${two} traces to no run`));
    const mixed = problems(record({ model: "grok-4.7", commits: [one] }), record({ commits: [two] }));
    assert.match(mixed, new RegExp(`^Fix: commit ${one} traces to a run on model grok-4\\.7 .*line 1`));
    assert.equal(mixed.includes(two), false);
    assert.match(problems(record({ event: "unknown", model: "unknown", commits: [one, two] })), /on model unknown/);
  });
});

test("docs-only and fixture-only commits need no run", () => {
  withCommits(["docs/note.md", "tests/fixtures/one.txt", "engine.ts"], (dir, shas) => {
    const problems = commitRunProblems(dir, runsOf([record()]), shas);
    assert.equal(problems.length, 1);
    assert.equal(problems[0]?.includes(shas[2] ?? "missing"), true);
  });
});

test("a later adopt record from a compliant run is the only way through for another run's commit", () => {
  withCommits(["one.ts", "two.ts"], (dir, [one = "", two = ""]) => {
    const pushed = record({ model: "grok-4.7", commits: [one] });
    const problems = (...records: Item[]): string => commitRunProblems(dir, runsOf(records), [one]).join("\n");
    assert.equal(problems(pushed, adopt([one])), "");
    assert.equal(problems(pushed, adopt([one, two], { agentId: otherAgent, model: "grok-5" })), "");
    for (const records of [
      [pushed, adopt([two])],
      [adopt([one]), pushed],
      [pushed, adopt([one], { model: "grok-4.7" })],
      [pushed, adopt([one], { model: "unknown" })],
      [pushed, record()],
    ]) {
      assert.match(problems(...records), /traces to a run on model grok-4\.7/, JSON.stringify(records));
    }
  });
});

test("another model passes only with an Opus refusal for both the launch and the switch", () => {
  withCommits(["one.ts"], (dir, [one = ""]) => {
    const launchRefused = record({ agentId: null, event: "launch", refusal, startedAt: at(0) });
    const switchRefused = record({ event: "switch", refusal, startedAt: at(1) });
    const pushed = record({ model: "grok-4.7", commits: [one], startedAt: at(2) });
    const problems = (...records: Item[]): string => commitRunProblems(dir, runsOf(records), [one]).join("\n");
    assert.equal(problems(launchRefused, switchRefused, pushed), "");
    assert.equal(problems(record({ agentId: null, event: "launch", refusal, branch: "unknown", startedAt: at(0) }), switchRefused, pushed), "");
    for (const records of [
      [launchRefused, pushed],
      [switchRefused, pushed],
      [launchRefused, pushed, record({ event: "switch", refusal, startedAt: at(3) })],
      [launchRefused, record({ event: "switch", refusal, model: "grok-5", startedAt: at(1) }), pushed],
      [record({ agentId: null, event: "launch", refusal, model: "grok-5", startedAt: at(0) }), switchRefused, pushed],
    ]) {
      assert.match(problems(...records), /on model grok-4\.7/, JSON.stringify(records));
    }
  });
});

function refusalWindow(check: (problems: (...records: Item[]) => string, one: string) => void): void {
  withCommits(["one.ts"], (dir, [one = ""]) => {
    check((...records) => commitRunProblems(dir, runsOf(records), [one]).join("\n"), one);
  });
}

const launchRefused = record({ agentId: null, event: "launch", refusal, branch: "unknown", startedAt: at(0) });
const switchRefused = record({ agentId: otherAgent, event: "switch", refusal, startedAt: at(1) });

function grokRun(one: string, minute: number): Record<string, unknown> {
  return record({ model: "grok-4.7", commits: [one], startedAt: at(minute) });
}

test("a grok run inside the window with both refusals passes", () => {
  refusalWindow((problems, one) => {
    assert.equal(problems(launchRefused, switchRefused, grokRun(one, 2)), "");
  });
});

test("a grok run that starts after a later successful Opus run fails", () => {
  refusalWindow((problems, one) => {
    assert.match(problems(launchRefused, switchRefused, record({ startedAt: at(3) }), grokRun(one, 4)), /on model grok-4\.7/);
    assert.match(
      problems(launchRefused, switchRefused, record({ model: "grok-5", startedAt: at(2) }), grokRun(one, 3)),
      /on model grok-4\.7/,
    );
  });
});

test("a grok run that starts before the refusal fails", () => {
  refusalWindow((problems, one) => {
    const laterLaunch = record({ agentId: null, event: "launch", refusal, startedAt: at(1) });
    const laterSwitch = record({ event: "switch", refusal, startedAt: at(2) });
    assert.match(problems(grokRun(one, 0), laterLaunch, laterSwitch), /on model grok-4\.7/);
    assert.match(problems(launchRefused, grokRun(one, 1), laterSwitch), /on model grok-4\.7/);
  });
});

test("a grok run inside the window with only one of the two refusals fails", () => {
  refusalWindow((problems, one) => {
    assert.match(problems(launchRefused, grokRun(one, 2)), /on model grok-4\.7/);
    assert.match(problems(switchRefused, grokRun(one, 2)), /on model grok-4\.7/);
    const closed = [launchRefused, record({ startedAt: at(2) }), record({ event: "switch", refusal, startedAt: at(3) })];
    assert.match(problems(...closed, grokRun(one, 4)), /on model grok-4\.7/);
  });
});

test("the validator refuses malformed records", () => {
  const cases: ReadonlyArray<readonly [string, RegExp]> = [
    ["", /has no run records/],
    ["{not json", /line 1 is not valid JSON/],
    [JSON.stringify(record({ startedAt: "2027-01-01T10:00:00" })), /line 1 .*startedAt/],
    [JSON.stringify(record({ startedAt: "2027-13-01T10:00:00+11:00" })), /line 1 .*startedAt/],
    [JSON.stringify(record({ agentId: null, event: "launch" })), /line 1 .*refusal/],
    [JSON.stringify(record({ refusal: "unknown" })), /line 1 .*refusal/],
    [JSON.stringify(record({ refusal: "A steer only adds context to the running turn and cannot change the model." })), /line 1 .*refusal/],
    [JSON.stringify(record({ extra: true })), /line 1 /],
    [JSON.stringify(record({ commits: ["f27f6bf"] })), /line 1 .*commits/],
    [JSON.stringify(record({ event: "switch", refusal, commits: [firstGrok] })), /line 1 .*commits/],
    [JSON.stringify(record({ event: "unknown" })), /line 1 .*model/],
    [JSON.stringify(record({ adopts: [firstGrok] })), /line 1 .*adopts/],
    [JSON.stringify(record({ event: "adopt" })), /line 1 .*adopts/],
    [JSON.stringify(adopt([firstGrok], { verdicts: {} })), /line 1 needs exactly one verdict/],
    [JSON.stringify(adopt([firstGrok], { verdicts: { [firstGrok]: " " } })), /line 1 .*verdicts/],
    [
      JSON.stringify(record({ commits: [firstGrok] })) + "\n" + JSON.stringify(record({ commits: [firstGrok] })),
      /line 2 lists commit f27f6bf\w+, which line 1 already lists/,
    ],
    [
      JSON.stringify(record()) + "\n" + JSON.stringify(record({ startedAt: "2027-01-01T09:59:00+11:00" })),
      /line 2 starts before an earlier record/,
    ],
  ];
  for (const [text, expected] of cases) assert.match(readAgentRuns(text).problems.join("\n"), expected, text);
  for (const key of ["agentId", "branch", "issues", "event", "model", "effort", "startedAt", "startedBy", "refusal", "commits"]) {
    const item = record();
    delete item[key];
    assert.match(readAgentRuns(JSON.stringify(item)).problems.join("\n"), new RegExp(key));
  }
});

test("the recorded grok-4.7 commits fail on real history until they are adopted", () => {
  const read = readAgentRuns(readFileSync(join(root, "docs/agent-runs.jsonl"), "utf8"));
  assert.deepEqual(read.problems, []);
  const recorded = read.runs.filter((item) => item.event !== "adopt");
  const shas = commitsInRange(root, `${release}..${firstHead}`);
  assert.equal(shas.length, 5);
  const problems = commitRunProblems(root, recorded, shas);
  assert.equal(problems.length, 2, problems.join("\n"));
  for (const [index, sha] of [firstGrok, secondGrok].entries()) {
    assert.match(problems[index] ?? "", new RegExp(`^Fix: commit ${sha} traces to a run on model grok-4\\.7`));
  }
  const line = Math.max(...read.runs.map((item) => item.line)) + 1;
  const [adopted] = runsOf([adopt([firstGrok, secondGrok])]);
  assert.ok(adopted);
  assert.deepEqual(commitRunProblems(root, [...recorded, { ...adopted, line }], shas), []);
});

test("the command reads the pull request range and fails closed on bad input", () => {
  const before = `${release}^`;
  const listed = run([], { HEAD_REF: branch, BASE_SHA: before, HEAD_SHA: release });
  assert.equal(listed.status, 0, listed.output);
  for (const head of ["main", "v0.5.11"]) {
    const other = run([], { HEAD_REF: head, BASE_SHA: before, HEAD_SHA: release });
    assert.equal(other.status, 0, other.output);
  }
  assert.equal(run(["--range", `${before}..${release}`], { HEAD_REF: "main" }).status, 0);
  const empty = run(["--range", `${release}..${release}`]);
  assert.equal(empty.status, 0, empty.output);
  assert.match(empty.output, /agent-runs: ok \(0 commits/);
  for (const args of [["--range"], ["--range", "HEAD"], ["--range", `${"0".repeat(39)}1..HEAD`], ["--other", "a..b"]]) {
    assert.equal(run(args).status, 1, args.join(" "));
  }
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
  assert.deepEqual(step?.env, {
    HEAD_REF: "${{ github.head_ref }}",
    BASE_SHA: "${{ github.event.pull_request.base.sha }}",
    HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
  });
  for (const item of job?.steps ?? []) if (item.uses !== undefined) assert.match(item.uses, /@[0-9a-f]{40}$/);
});

test("a pre-rule commit named by the attribution override passes the run check", () => {
  withCommits(["one.ts"], (dir, [one = ""]) => {
    mkdirSync(join(dir, "docs", "decisions"), { recursive: true });
    writeFileSync(
      join(dir, "docs", "decisions", "0011-pre-rule-attribution-overrides.md"),
      ["# Override", "", "## Date", "", "2027-01-01", "", "Attribution override: " + one + " authored before the cloud-agent rule of 2027-01-01.", ""].join("\n"),
    );
    assert.deepEqual(commitRunProblems(dir, runsOf([record()]), [one]), []);
  });
});

test("a pre-rule commit missing from the attribution override fails the run check", () => {
  withCommits(["one.ts"], (dir, [one = ""]) => {
    mkdirSync(join(dir, "docs", "decisions"), { recursive: true });
    writeFileSync(
      join(dir, "docs", "decisions", "0011-pre-rule-attribution-overrides.md"),
      ["# Override", "", "## Date", "", "2027-01-01", "", "Attribution override: " + "0".repeat(40) + " authored before the cloud-agent rule of 2027-01-01.", ""].join("\n"),
    );
    assert.match(commitRunProblems(dir, runsOf([record()]), [one]).join("\n"), new RegExp(`^Fix: commit ${one} traces to no run`));
  });
});

test("a post-rule untraced commit still fails when the head branch is not a cloud branch", () => {
  withCommits(["one.ts"], (dir, [one = ""]) => {
    assert.match(commitRunProblems(dir, runsOf([record()]), [one]).join("\n"), new RegExp(`^Fix: commit ${one} traces to no run`));
  });
});

test("a pull request from any branch is checked commit by commit", () => {
  const traced = run([], { HEAD_REF: "v0.5.11", BASE_SHA: release, HEAD_SHA: firstHead });
  assert.equal(traced.status, 0, traced.output);
  assert.match(traced.output, /agent-runs: ok \(5 commits/);
  const adopted = run([], { HEAD_REF: "main", BASE_SHA: "bdbe463d0cf3d3c0ed58e34b7db0b044fd84443d", HEAD_SHA: "HEAD" });
  assert.equal(adopted.status, 0, adopted.output);
});


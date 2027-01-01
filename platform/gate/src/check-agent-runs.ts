import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { Ajv2020 } from "ajv/dist/2020.js";

import { commitsInRange, commitTouchesCode } from "./check-attribution.ts";
import { isDirectRun } from "./is-main.ts";
import { headRef } from "./pr-diff.ts";
import { repoRoot } from "./repo-root.ts";

const RECORD_FILE = "docs/agent-runs.jsonl";
const OPUS = "claude-opus-5-6";
const ALLOWED_MODELS: readonly string[] = [OPUS, "grok-5"];

type AgentRun = {
  readonly agentId: string | null;
  readonly branch: string | readonly string[];
  readonly event: "launch" | "follow-up" | "switch" | "adopt" | "unknown";
  readonly model: string;
  readonly startedAt: string;
  readonly refusal: string | null;
  readonly commits: readonly string[];
  readonly adopts?: readonly string[];
  readonly verdicts?: Readonly<Record<string, string>>;
};

export type RecordedRun = AgentRun & { readonly line: number };

const schemaFile = join(repoRoot(import.meta.url), "config", "schema", "agent-runs.schema.json");
const validate = new Ajv2020({ allErrors: true, strict: false }).compile<AgentRun>(JSON.parse(readFileSync(schemaFile, "utf8")));

function branchesOf(run: AgentRun): readonly string[] {
  return typeof run.branch === "string" ? [run.branch] : run.branch;
}

export function isCloudAgentBranch(branch: string): boolean {
  return /^v.*-cloud/.test(branch);
}

export function readAgentRuns(text: string): { runs: RecordedRun[]; problems: string[] } {
  const runs: RecordedRun[] = [];
  const problems: string[] = [];
  const latestStart = new Map<string, number>();
  const tracedAt = new Map<string, number>();
  const body = text.replace(/\n$/, "");
  if (body === "") return { runs, problems: [`Fix: ${RECORD_FILE} has no run records.`] };
  for (const [index, source] of body.split("\n").entries()) {
    const line = index + 1;
    const where = `Fix: ${RECORD_FILE} line ${line}`;
    let value: unknown;
    try {
      value = JSON.parse(source);
    } catch {
      problems.push(`${where} is not valid JSON.`);
      continue;
    }
    if (!validate(value)) {
      const details = (validate.errors ?? []).map((error) => `${error.instancePath.slice(1)} ${error.message ?? ""}`.trim());
      problems.push(`${where} does not match the schema: ${details.join("; ")}.`);
      continue;
    }
    if (value.startedAt !== "unknown") {
      const started = Date.parse(value.startedAt);
      if (Number.isNaN(started)) {
        problems.push(`${where} has a startedAt that is not a real time.`);
        continue;
      }
      for (const branch of branchesOf(value)) {
        if (started < (latestStart.get(branch) ?? started)) {
          problems.push(`${where} starts before an earlier record for ${branch}. Append records in order.`);
        }
        latestStart.set(branch, started);
      }
    }
    for (const sha of value.commits) {
      const earlier = tracedAt.get(sha);
      if (earlier !== undefined) problems.push(`${where} lists commit ${sha}, which line ${earlier} already lists.`);
      tracedAt.set(sha, line);
    }
    if ([...(value.adopts ?? [])].sort().join() !== Object.keys(value.verdicts ?? {}).sort().join()) {
      problems.push(`${where} needs exactly one verdict for each adopted commit.`);
    }
    runs.push({ ...value, line });
  }
  return { runs, problems };
}

function startedAt(run: RecordedRun): number | undefined {
  const time = Date.parse(run.startedAt);
  return Number.isNaN(time) ? undefined : time;
}

function refusalCovers(runs: readonly RecordedRun[], refusal: RecordedRun, run: RecordedRun): boolean {
  const refused = startedAt(refusal);
  const started = startedAt(run);
  if (refused === undefined || started === undefined || started <= refused) return false;
  return !runs.some((item) => {
    const time = startedAt(item);
    const approved = item.refusal === null && (item.model.startsWith("claude-opus-") || item.model === "grok-5");
    return approved && time !== undefined && time > refused && time < started;
  });
}

function opusRefused(runs: readonly RecordedRun[], run: RecordedRun): boolean {
  const refusals = runs.filter(
    (item) => item.line < run.line && item.refusal !== null && item.model === OPUS && refusalCovers(runs, item, run),
  );
  return refusals.some((item) => item.event === "launch") && refusals.some((item) => item.event === "switch");
}

function isCompliant(runs: readonly RecordedRun[], run: RecordedRun): boolean {
  return run.refusal === null && (ALLOWED_MODELS.includes(run.model) || opusRefused(runs, run));
}

export function commitRunProblems(root: string, runs: readonly RecordedRun[], shas: readonly string[]): string[] {
  const problems: string[] = [];
  for (const sha of shas) {
    if (!commitTouchesCode(root, sha)) continue;
    const traced = runs.find((run) => run.commits.includes(sha));
    if (traced !== undefined && isCompliant(runs, traced)) continue;
    const adopted = runs.some(
      (run) => run.line > (traced?.line ?? 0) && run.adopts?.includes(sha) === true && isCompliant(runs, run),
    );
    if (adopted) continue;
    const reason =
      traced === undefined
        ? `traces to no run in ${RECORD_FILE}`
        : `traces to a run on model ${traced.model} (${RECORD_FILE} line ${traced.line})`;
    problems.push(
      `Fix: commit ${sha} ${reason}. Record the ${ALLOWED_MODELS.join(" or ")} run that pushed it, or have such a run review and adopt it.`,
    );
  }
  return problems;
}

function git(root: string, args: readonly string[]): string {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`Fix: git ${args[0]} failed. The agent run check fails closed.`);
  return result.stdout.trim();
}

function nearestBase(root: string): string {
  const names = git(root, ["for-each-ref", "--format=%(refname:lstrip=3)", "refs/remotes/origin"]).split("\n");
  const bases = names
    .filter((name) => name === "main" || (/^v\d/.test(name) && !isCloudAgentBranch(name)))
    .map((name) => ({ name, ahead: Number(git(root, ["rev-list", "--count", `origin/${name}..HEAD`])) }))
    .sort((left, right) => left.ahead - right.ahead);
  const nearest = bases[0];
  if (nearest === undefined) throw new Error("Fix: no base branch was found. Pass --range A..B.");
  return `origin/${nearest.name}`;
}

function pullRequestRange(root: string): string {
  const base = (process.env.BASE_SHA ?? "").trim();
  const head = (process.env.HEAD_SHA ?? "").trim();
  return `${base === "" ? nearestBase(root) : base}..${head === "" ? "HEAD" : head}`;
}

function parseRange(argv: readonly string[]): string | undefined {
  if (argv.length === 0) return undefined;
  const [name, value] = argv;
  if (argv.length !== 2 || name !== "--range" || value === undefined || !value.includes("..")) {
    throw new Error("Fix: use --range A..B.");
  }
  return value;
}

function main(): void {
  const root = repoRoot(import.meta.url);
  const requested = parseRange(process.argv.slice(2));
  const file = join(root, RECORD_FILE);
  if (!existsSync(file)) throw new Error(`Fix: ${RECORD_FILE} is missing.`);
  const read = readAgentRuns(readFileSync(file, "utf8"));
  if (read.problems.length > 0) throw new Error(read.problems.join("\n"));
  const branch = headRef(root, process.env);
  if (requested === undefined && !isCloudAgentBranch(branch)) {
    console.log(`agent-runs: ok (${branch} is not a cloud-agent branch)`);
    return;
  }
  const range = requested ?? pullRequestRange(root);
  const commits = commitsInRange(root, range);
  const problems = commitRunProblems(root, read.runs, commits);
  if (problems.length > 0) throw new Error(problems.join("\n"));
  console.log(`agent-runs: ok (${commits.length} commits in ${range})`);
}

if (isDirectRun(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Fix: the agent run check failed.");
    process.exit(1);
  }
}

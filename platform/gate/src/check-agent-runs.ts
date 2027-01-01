import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { Ajv2020 } from "ajv/dist/2020.js";

import { isDirectRun } from "./is-main.ts";
import { headRef } from "./pr-diff.ts";
import { repoRoot } from "./repo-root.ts";

const RECORD_FILE = "docs/agent-runs.jsonl";
const OPUS = "claude-opus-5-6";
const ALLOWED_MODELS: readonly string[] = [OPUS, "grok-5"];

type AgentRun = {
  readonly agentId: string | null;
  readonly branch: string | readonly string[];
  readonly event: "launch" | "follow-up" | "switch";
  readonly model: string;
  readonly startedAt: string;
  readonly refusal: string | null;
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
    runs.push({ ...value, line });
  }
  return { runs, problems };
}

export function latestRun(runs: readonly RecordedRun[], branch: string): RecordedRun | undefined {
  return runs.filter((run) => run.refusal === null && branchesOf(run).includes(branch)).at(-1);
}

function opusRefused(runs: readonly RecordedRun[], branch: string, latest: RecordedRun): boolean {
  const refusals = runs.filter((run) => run.line < latest.line && run.refusal !== null && run.model === OPUS);
  const launch = refusals.some(
    (run) =>
      run.event === "launch" && (run.agentId === latest.agentId || (run.agentId === null && branchesOf(run).includes(branch))),
  );
  return launch && refusals.some((run) => run.event === "switch" && run.agentId === latest.agentId);
}

export function branchRunProblems(runs: readonly RecordedRun[], branch: string): string[] {
  const latest = latestRun(runs, branch);
  if (latest === undefined) return [`Fix: cloud-agent branch ${branch} has no run record in ${RECORD_FILE}.`];
  if (ALLOWED_MODELS.includes(latest.model) || opusRefused(runs, branch, latest)) return [];
  return [
    `Fix: the latest run on ${branch} (${RECORD_FILE} line ${latest.line}) used ${latest.model}. Use ${ALLOWED_MODELS.join(" or ")}, or record the exact Opus refusal for both the launch and the model switch.`,
  ];
}

function parseArgs(argv: readonly string[]): { branch?: string; asOf?: number } {
  const parsed: { branch?: string; asOf?: number } = {};
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    const value = argv[index + 1];
    if (name === "--branch" && value !== undefined && value !== "") parsed.branch = value;
    else if (name === "--as-of" && value !== undefined && !Number.isNaN(Date.parse(value))) parsed.asOf = Date.parse(value);
    else throw new Error("Fix: use --branch NAME and --as-of ISO-8601-TIME.");
  }
  return parsed;
}

function main(): void {
  const root = repoRoot(import.meta.url);
  const args = parseArgs(process.argv.slice(2));
  const file = join(root, RECORD_FILE);
  if (!existsSync(file)) throw new Error(`Fix: ${RECORD_FILE} is missing.`);
  const read = readAgentRuns(readFileSync(file, "utf8"));
  if (read.problems.length > 0) throw new Error(read.problems.join("\n"));
  const branch = args.branch ?? headRef(root, process.env);
  if (!isCloudAgentBranch(branch)) {
    console.log(`agent-runs: ok (${branch} is not a cloud-agent branch)`);
    return;
  }
  const { asOf } = args;
  const runs = asOf === undefined ? read.runs : read.runs.filter((run) => Date.parse(run.startedAt) <= asOf);
  const problems = branchRunProblems(runs, branch);
  if (problems.length > 0) throw new Error(problems.join("\n"));
  const latest = latestRun(runs, branch);
  console.log(`agent-runs: ok (${branch}, line ${latest?.line}, ${latest?.model})`);
}

if (isDirectRun(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Fix: the agent run check failed.");
    process.exit(1);
  }
}

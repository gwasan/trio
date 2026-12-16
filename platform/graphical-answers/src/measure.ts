import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

import { repoRoot } from "../../gate/src/repo-root.ts";
import { answerTurn } from "./answer.ts";
import { componentNames } from "./messages.ts";
import { liveModel, type ModelClient } from "./model.ts";
import { evalFile } from "./paths.ts";

export type EvalRequest = {
  readonly id: string;
  readonly text: string;
  readonly expect: readonly string[];
  readonly holdout: boolean;
};

export type EvalSet = {
  readonly repeats: number;
  readonly requests: readonly EvalRequest[];
};

export type RequestScore = {
  readonly correct: number;
  readonly requests: number;
  readonly components: readonly string[];
};

export type Measurement = {
  readonly mode: "live" | "fixture";
  readonly live: boolean;
  readonly reason: string;
  readonly requests: number;
  readonly correct: number;
  readonly rate: number;
  readonly byRequest: Readonly<Record<string, RequestScore>>;
};

export function loadEval(file: string): EvalSet {
  const parsed = parse(readFileSync(file, "utf8")) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Fix: the evaluation file is not an object.");
  }
  const record = parsed as Record<string, unknown>;
  const repeats = record.repeats;
  if (typeof repeats !== "number" || repeats < 1 || !Array.isArray(record.requests)) {
    throw new Error("Fix: the evaluation file is missing repeats or requests.");
  }
  return {
    repeats,
    requests: record.requests.map((item) => readRequest(item)),
  };
}

export async function runMeasurement(input: {
  readonly requests: readonly EvalRequest[];
  readonly repeats: number;
  readonly model: ModelClient | undefined;
  readonly live: boolean;
  readonly reason: string;
  readonly now: Date;
}): Promise<Measurement> {
  const byRequest: Record<string, RequestScore> = {};
  let correct = 0;
  let requests = 0;
  for (const item of input.requests) {
    const seen: string[] = [];
    let hits = 0;
    for (let index = 0; index < input.repeats; index += 1) {
      requests += 1;
      const names = await componentsFor(item.text, input.model, input.now);
      if (seen.length === 0) seen.push(...names);
      if (sameSet(names, item.expect)) hits += 1;
    }
    correct += hits;
    byRequest[item.id] = { correct: hits, requests: input.repeats, components: seen };
  }
  return {
    mode: input.live ? "live" : "fixture",
    live: input.live,
    reason: input.reason,
    requests,
    correct,
    rate: requests === 0 ? 0 : correct / requests,
    byRequest,
  };
}

async function componentsFor(text: string, model: ModelClient | undefined, now: Date): Promise<string[]> {
  const root = repoRoot(import.meta.url);
  const reply = await answerTurn({
    team: "payments",
    body: { text },
    appRoot: root,
    transitionsFile: join(root, "config/transitions.yaml"),
    fixtures: true,
    now,
    token: "",
    tokenEnv: "GITHUB_TOKEN",
    repository: "gwasan/trio",
    ...(model === undefined ? {} : { model }),
  });
  return componentNames(reply.body.messages);
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item) => right.includes(item));
}

function readRequest(value: unknown): EvalRequest {
  if (typeof value !== "object" || value === null) throw new Error("Fix: an evaluation request is not an object.");
  const request = value as Record<string, unknown>;
  if (typeof request.id !== "string" || typeof request.text !== "string" || !Array.isArray(request.expect) || request.expect.some((item) => typeof item !== "string")) {
    throw new Error("Fix: an evaluation request is missing an id, text, or expect list.");
  }
  return { id: request.id, text: request.text, expect: request.expect as string[], holdout: request.holdout === true };
}

function awsPresent(): boolean {
  for (const name of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_BEARER_TOKEN_BEDROCK", "AWS_PROFILE"]) {
    const value = process.env[name];
    if (value !== undefined && value !== "") return true;
  }
  return false;
}

function fixtureReason(): string {
  const aws = awsPresent()
    ? " AWS environment variables are present, and this script does not call Bedrock."
    : "";
  return `Live measurement was not run. TRIO_BASE_URL and a model key (TRIO_API_KEY or TRIO_API_KEY_ENV) are not both set, so the script used the deterministic catalog fixture.${aws}`;
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const evaluation = loadEval(evalFile());
  const live = liveModel();
  const measurement = await runMeasurement({
    requests: evaluation.requests,
    repeats: evaluation.repeats,
    model: live,
    live: live !== undefined,
    reason: live === undefined ? fixtureReason() : "The configured OpenAI-compatible endpoint was called.",
    now: new Date("2026-12-16T00:00:00Z"),
  });
  process.stdout.write(`${JSON.stringify(measurement, null, 2)}\n`);
}

if (isDirectRun()) {
  main().catch(() => {
    process.stderr.write("Fix: the graphical measurement could not be run.\n");
    process.exit(1);
  });
}

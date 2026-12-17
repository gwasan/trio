import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

import { repoRoot } from "../../gate/src/repo-root.ts";
import { answerTurn } from "./answer.ts";
import { contentAgrees } from "./content.ts";
import { componentNames } from "./messages.ts";
import { liveModel, type ModelClient, type ReplyAttempt } from "./model.ts";
import { evalFile } from "./paths.ts";
import { validateCatalog } from "./schema.ts";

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
  readonly holdouts: number;
  readonly holdoutsCorrect: number;
  readonly elapsedMs: number;
  readonly costUsd: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly modelId: string;
  readonly replyLog: string;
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
  const started = Date.now();
  const byRequest: Record<string, RequestScore> = {};
  let correct = 0;
  let requests = 0;
  let holdouts = 0;
  let holdoutsCorrect = 0;
  for (const item of input.requests) {
    const seen: string[] = [];
    let hits = 0;
    for (let index = 0; index < input.repeats; index += 1) {
      requests += 1;
      const scored = await scoreOne(item.text, item.expect, input.model, input.now);
      if (seen.length === 0) seen.push(...scored.names);
      if (scored.correct) hits += 1;
    }
    correct += hits;
    if (item.holdout) {
      holdouts += input.repeats;
      holdoutsCorrect += hits;
    }
    byRequest[item.id] = { correct: hits, requests: input.repeats, components: seen };
  }
  return {
    mode: input.live ? "live" : "fixture",
    live: input.live,
    reason: input.reason,
    requests,
    correct,
    rate: requests === 0 ? 0 : correct / requests,
    holdouts,
    holdoutsCorrect,
    elapsedMs: Date.now() - started,
    costUsd: input.model?.costUsd?.() ?? 0,
    inputTokens: input.model?.usage?.().inputTokens ?? 0,
    outputTokens: input.model?.usage?.().outputTokens ?? 0,
    modelId: input.model?.modelId?.() ?? "",
    replyLog: replyLogPath(),
    byRequest,
  };
}

export function replyCountedCorrect(expect: readonly string[], body: { failed?: unknown; messages?: unknown }): boolean {
  if (body.failed === true) return false;
  if (!validateCatalog(body.messages)) return false;
  return sameSet(componentNames(body.messages), expect);
}

async function scoreOne(
  text: string,
  expect: readonly string[],
  model: ModelClient | undefined,
  now: Date,
): Promise<{ names: string[]; correct: boolean }> {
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
  if (!replyCountedCorrect(expect, reply.body)) return { names: componentNames(reply.body.messages), correct: false };
  if (model === undefined) return { names: componentNames(reply.body.messages), correct: true };
  const fixture = await answerTurn({
    team: "payments",
    body: { text },
    appRoot: root,
    transitionsFile: join(root, "config/transitions.yaml"),
    fixtures: true,
    now,
    token: "",
    tokenEnv: "GITHUB_TOKEN",
    repository: "gwasan/trio",
  });
  return {
    names: componentNames(reply.body.messages),
    correct: contentAgrees(reply.body.messages, fixture.body.messages),
  };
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

export function replyLogPath(): string {
  return "test-results/graphical-answers/replies.jsonl";
}

const secretText =
  /AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]+|sk-[A-Za-z0-9]{8,}|Bearer\s+[A-Za-z0-9._-]+|IQoJ[A-Za-z0-9/+=]{16,}|FwoG[A-Za-z0-9/+=]{16,}/g;
const secretKey = /^(authorization|api[-_]?key|token|secret|password|aws[-_]?secret[-_]?access[-_]?key|aws[-_]?session[-_]?token)$/i;
const awsSecret = /[A-Za-z0-9/+]{40}/g;

export function redactReply(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map((item) => redactReply(item));
  if (typeof value === "object" && value !== null) {
    const copy: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) copy[key] = secretKey.test(key) ? "[redacted]" : redactReply(child);
    return copy;
  }
  return value;
}

export function writeReplyLog(file: string, replies: readonly ReplyAttempt[], requests: readonly { id: string; text: string }[] = []): void {
  mkdirSync(dirname(file), { recursive: true });
  const lines = replies.map((reply) => {
    const id = requests.find((request) => request.text === reply.prompt)?.id ?? "";
    return JSON.stringify(redactReply({ id, prompt: reply.prompt, attempt: reply.attempt, raw: reply.raw, errors: reply.errors }));
  });
  writeFileSync(file, lines.length === 0 ? "" : `${lines.join("\n")}\n`);
}

function redactSecrets(text: string): string {
  const named = text.replace(secretText, "[redacted]");
  return named.replace(awsSecret, (token, offset) => {
    const before = named[offset - 1] ?? "";
    const after = named[offset + token.length] ?? "";
    if (/[A-Za-z0-9/+]/.test(before) || /[A-Za-z0-9/+]/.test(after)) return token;
    if (!/[A-Z]/.test(token) || !/[a-z]/.test(token) || !/\d/.test(token) || !/[+/]/.test(token)) return token;
    return "[redacted]";
  });
}

function fixtureReason(): string {
  return "Live measurement was not run. Set TRIO_PROVIDER=bedrock and TRIO_BEDROCK_MODE=aws to call the provider registry in the configured region. A shaped provider needs TRIO_BASE_URL and TRIO_API_KEY_ENV (an env:NAME reference, not a raw key). This run used the deterministic catalog fixture.";
}

function liveReason(): string {
  const model = process.env.TRIO_MODEL;
  const name = model !== undefined && /^[A-Za-z0-9._:-]{1,128}$/.test(model) ? ` Model ${model}.` : "";
  return `The provider adapter registry was called. Spend is metered with a 1 USD cap for this process. inputTokens and outputTokens are the summed model usage.${name}`;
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
    reason: live === undefined ? fixtureReason() : liveReason(),
    now: new Date("2026-12-16T00:00:00Z"),
  });
  const root = repoRoot(import.meta.url);
  writeReplyLog(join(root, measurement.replyLog), live?.replies?.() ?? [], evaluation.requests);
  process.stdout.write(`${JSON.stringify(measurement, null, 2)}\n`);
}

if (isDirectRun()) {
  main().catch(() => {
    process.stderr.write("Fix: the graphical measurement could not be run.\n");
    process.exit(1);
  });
}

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { repoRoot } from "../../gate/src/repo-root.ts";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { answerTurn } from "../src/answer.ts";
import { loadEval, replyCountedCorrect, replyLogPath, runMeasurement, writeReplyLog, type Measurement } from "../src/measure.ts";
import { surface } from "../src/messages.ts";
import type { ModelClient } from "../src/model.ts";
import { evalFile } from "../src/paths.ts";
import { validateCatalog } from "../src/schema.ts";

const evaluation = loadEval(evalFile());
const now = new Date("2026-12-16T00:00:00Z");

test("the fixture evaluation scores the configured requests", async () => {
  const measurement = await runMeasurement({
    requests: evaluation.requests,
    repeats: evaluation.repeats,
    model: undefined,
    live: false,
    reason: "fixture",
    now,
  });
  assert.equal(measurement.mode, "fixture");
  assert.equal(measurement.live, false);
  assert.equal(measurement.costUsd, 0);
  assert.equal(measurement.inputTokens, 0);
  assert.equal(measurement.outputTokens, 0);
  assert.equal(measurement.modelId, "");
  assert.equal(measurement.replyLog, replyLogPath());
  assert.equal(typeof measurement.elapsedMs, "number");
  assert.equal(measurement.holdouts, evaluation.requests.filter((request) => request.holdout).length);
  assert.equal(measurement.requests, evaluation.requests.length * evaluation.repeats);
  assert.ok(measurement.requests >= 20);
  assert.equal(measurement.correct / measurement.requests, measurement.rate);
  for (const id of ["pr-merged", "features-grouped", "week-machine", "sizes-chart", "spec-count", "mixed-sizes", "filter-form", "weather-joke"]) {
    assert.equal(measurement.byRequest[id]?.correct, evaluation.repeats, id);
  }
  assert.ok(evaluation.requests.filter((request) => request.holdout).length >= 5);
});

test("a model that always returns one component is not counted as correct for the others", async () => {
  const stat = surface([{ id: "root", component: "Stat", label: "Items", value: "1" }], "Items");
  const wrong: ModelClient = { async compose() { return stat; } };
  const measurement = await runMeasurement({
    requests: evaluation.requests,
    repeats: 1,
    model: wrong,
    live: false,
    reason: "fixture",
    now,
  });
  assert.equal(measurement.byRequest["pr-merged"]?.correct, 0);
  assert.ok(measurement.correct < measurement.requests);
});

test("a model reply that fails the schema is incorrect for every request", async () => {
  const broken: ModelClient = { async compose() { return { not: "catalog" }; } };
  const measurement = await runMeasurement({
    requests: evaluation.requests,
    repeats: 1,
    model: broken,
    live: true,
    reason: "recorded",
    now,
  });
  assert.equal(measurement.correct, 0);
  assert.equal(measurement.holdoutsCorrect, 0);
  assert.equal(measurement.byRequest["spec-count"]?.correct, 0);
  assert.equal(measurement.byRequest["holdout-count"]?.correct, 0);
});

test("the measurement script reports the fixture mode when no provider is set", () => {
  const env = { ...process.env };
  for (const name of ["TRIO_API_KEY", "TRIO_API_KEY_ENV", "TRIO_BASE_URL", "TRIO_PROVIDER", "TRIO_BEDROCK_MODE", "TRIO_MODEL", "TRIO_SPEND_CAP_USD"]) {
    delete env[name];
  }
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "platform/graphical-answers/src/measure.ts"], {
    cwd: repoRoot(import.meta.url),
    env,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout) as Measurement;
  assert.equal(report.mode, "fixture");
  assert.equal(report.live, false);
  assert.ok(report.requests >= 20);
  assert.equal(report.byRequest["pr-merged"]?.correct, 1);
  assert.match(report.reason, /Live measurement was not run/);
  assert.equal(report.inputTokens, 0);
  assert.equal(report.outputTokens, 0);
  assert.equal(report.modelId, "");
  assert.equal(report.replyLog, replyLogPath());
});

test("the reply log redacts a secret and keeps the validation error", () => {
  const file = join(mkdtempSync(join(tmpdir(), "trio-replies-")), "replies.jsonl");
  writeReplyLog(file, [
    {
      prompt: "how many specs are there",
      attempt: 1,
      raw: { token: "AKIAIOSFODNN7EXAMPLE", input: { title: "specs" } },
      errors: ["components[0]: missing 'label'"],
    },
  ]);
  const text = readFileSync(file, "utf8");
  assert.match(text, /missing 'label'/);
  assert.equal(text.includes("AKIAIOSFODNN7EXAMPLE"), false);
  const more = join(mkdtempSync(join(tmpdir(), "trio-replies-")), "replies.jsonl");
  writeReplyLog(more, [
    {
      prompt: "how many specs are there",
      attempt: 1,
      raw: {
        github: "ghp_1234567890abcdefghijklmnopqrstuv",
        secret: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        session: "IQoJb3JpZ2luX2VjEAbEXAMPLESESSIONTOKEN",
        aws_secret_access_key: "plain-secret",
      },
      errors: ["components[0]: missing 'label'"],
    },
  ]);
  const redacted = readFileSync(more, "utf8");
  assert.match(redacted, /missing 'label'/);
  assert.equal(redacted.includes("ghp_1234567890abcdefghijklmnopqrstuv"), false);
  assert.equal(redacted.includes("wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"), false);
  assert.equal(redacted.includes("IQoJb3JpZ2luX2VjEAbEXAMPLESESSIONTOKEN"), false);
  assert.equal(redacted.includes("plain-secret"), false);
  const letters = "Ab".repeat(13) + "12345678901234";
  assert.equal(letters.length, 40);
  const plain = join(mkdtempSync(join(tmpdir(), "trio-replies-")), "replies.jsonl");
  writeReplyLog(plain, [{ prompt: "how many specs are there", attempt: 1, raw: { secret: letters, temporary: "ASIAIOSFODNN7EXAMPLE" }, errors: [] }]);
  const scrubbed = readFileSync(plain, "utf8");
  assert.equal(scrubbed.includes(letters), false);
  assert.equal(scrubbed.includes("ASIAIOSFODNN7EXAMPLE"), false);
});

test("redaction patterns for temporary keys and secret keys are present in the source", () => {
  const source = readFileSync(join(repoRoot(import.meta.url), "platform/graphical-answers/src/measure.ts"), "utf8");
  assert.equal(source.includes("ASIA[0-9A-Z]{16}"), true);
  assert.equal(source.includes("[A-Za-z0-9/+]{40}"), true);
});

test("removing the ASIA pattern leaves a temporary key visible", () => {
  const source = measureSource();
  const key = "ASIAIOSFODNN7EXAMPLE";
  assert.equal(applyRedaction(source, key).includes(key), false);
  const mutated = source.replace("ASIA[0-9A-Z]{16}|", "");
  assert.notEqual(mutated, source);
  assert.equal(applyRedaction(mutated, key).includes(key), true);
});

test("removing the 40-character pattern leaves a secret key visible", () => {
  const source = measureSource();
  const key = `${"Ab".repeat(13)}12345678901234`;
  assert.equal(key.length, 40);
  assert.equal(applyRedaction(source, key).includes(key), false);
  const mutated = source.replace("[A-Za-z0-9/+]{40}", "[A-Za-z0-9/+]{41}");
  assert.notEqual(mutated, source);
  assert.equal(applyRedaction(mutated, key).includes(key), true);
});

test("requiring a symbol in the secret pattern leaves a letter-digit secret visible", () => {
  const source = measureSource();
  const key = `${"Ab".repeat(13)}12345678901234`;
  assert.equal(source.includes("!/[+/]/.test(token)"), false);
  assert.equal(applyRedaction(source, key).includes(key), false);
  const mutated = source.replace(
    "if (!/[A-Z]/.test(token) || !/[a-z]/.test(token) || !/\\d/.test(token)) return token;",
    "if (!/[A-Z]/.test(token) || !/[a-z]/.test(token) || !/\\d/.test(token) || !/[+/]/.test(token)) return token;",
  );
  assert.notEqual(mutated, source);
  assert.equal(applyRedaction(mutated, key).includes(key), true);
});

function measureSource(): string {
  return readFileSync(join(repoRoot(import.meta.url), "platform/graphical-answers/src/measure.ts"), "utf8");
}

function applyRedaction(source: string, text: string): string {
  const named = source.match(/const secretText =\s*\/(.+)\/g;/);
  const secret = source.match(/const awsSecret = \/(.+)\/g;/);
  if (named === null || secret === null || named[1] === undefined || secret[1] === undefined) {
    throw new Error("Fix: the redaction patterns are not in the measure source.");
  }
  const namedText = text.replace(new RegExp(named[1], "g"), "[redacted]");
  const requiresSymbol = source.includes("!/[+/]/.test(token)");
  return namedText.replace(new RegExp(secret[1], "g"), (token, offset) => {
    const before = namedText[offset - 1] ?? "";
    const after = namedText[offset + token.length] ?? "";
    if (/[A-Za-z0-9/+]/.test(before) || /[A-Za-z0-9/+]/.test(after)) return token;
    if (!/[A-Z]/.test(token) || !/[a-z]/.test(token) || !/\d/.test(token)) return token;
    if (requiresSymbol && !/[+/]/.test(token)) return token;
    return "[redacted]";
  });
}

test("invented rows are incorrect even when the component names match", async () => {
  const request = evaluation.requests.find((item) => item.id === "pr-merged");
  assert.ok(request !== undefined);
  const table = surface(
    [
      {
        id: "root",
        component: "Table",
        title: "Merged pull requests",
        columns: ["title"],
        rows: [{ id: "r1", cells: ["Enterprise Architecture"] }],
      },
    ],
    "Merged",
  );
  assert.equal(validateCatalog(table), true);
  const invented: ModelClient = { async compose() { return table; } };
  const missed = await runMeasurement({ requests: [request], repeats: 1, model: invented, live: true, reason: "recorded", now });
  assert.equal(missed.byRequest["pr-merged"]?.correct, 0);
  const root = repoRoot(import.meta.url);
  const fixture = await answerTurn({
    team: "payments",
    body: { text: request.text },
    appRoot: root,
    transitionsFile: join(root, "config/transitions.yaml"),
    fixtures: true,
    now,
    token: "",
    tokenEnv: "GITHUB_TOKEN",
    repository: "gwasan/trio",
  });
  const copied: ModelClient = { async compose() { return fixture.body.messages; } };
  const matched = await runMeasurement({ requests: [request], repeats: 1, model: copied, live: true, reason: "recorded", now });
  assert.equal(matched.byRequest["pr-merged"]?.correct, 1);
});

test("measurement reports token counts from the model", async () => {
  const first = evaluation.requests[0];
  assert.ok(first !== undefined);
  const model: ModelClient = {
    async compose() {
      return surface([{ id: "root", component: "Stat", label: "specs", value: "1" }], "specs");
    },
    usage: () => ({ inputTokens: 11, outputTokens: 7 }),
    modelId: () => "recorded",
  };
  const measurement = await runMeasurement({
    requests: [first],
    repeats: 1,
    model,
    live: true,
    reason: "recorded",
    now,
  });
  assert.equal(measurement.inputTokens, 11);
  assert.equal(measurement.outputTokens, 7);
  assert.equal(measurement.modelId, "recorded");
});

test("a layout wrapper that changes the component set is incorrect", () => {
  const messages = surface(
    [
      { id: "root", component: "Column", children: ["table"] },
      { id: "table", component: "Table", title: "Merged", columns: ["title"], rows: [{ id: "r1", cells: ["one"] }] },
    ],
    "Merged",
  );
  assert.equal(validateCatalog(messages), true);
  assert.equal(replyCountedCorrect(["Table"], { messages }), false);
});

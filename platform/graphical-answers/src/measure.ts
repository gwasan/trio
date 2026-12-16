import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { loadCatalog, type IntentCatalog, type Phrase } from "./catalog.ts";
import { catalogFile } from "./paths.ts";
import { fixtureModel, liveModel, resolveComponent, type ModelClient } from "./model.ts";

const measured = ["merged_pull_requests", "features", "state_machine"] as const;

export type Measurement = {
  readonly mode: "live" | "fixture";
  readonly live: boolean;
  readonly reason: string;
  readonly requests: number;
  readonly correct: number;
  readonly rate: number;
  readonly byIntent: Readonly<Record<string, { correct: number; requests: number }>>;
};

export async function runMeasurement(input: {
  readonly catalog: IntentCatalog;
  readonly repeats: number;
  readonly model: ModelClient | undefined;
  readonly live: boolean;
  readonly reason: string;
}): Promise<Measurement> {
  const phrases = measured.map((id) => {
    const phrase = input.catalog.phrases.find((item) => item.id === id);
    if (phrase === undefined) throw new Error("Fix: the measurement phrase is missing from the catalog.");
    return phrase;
  });
  const byIntent: Record<string, { correct: number; requests: number }> = {};
  let correct = 0;
  let requests = 0;
  for (const phrase of phrases) {
    const tally = { correct: 0, requests: 0 };
    for (let index = 0; index < input.repeats; index += 1) {
      tally.requests += 1;
      requests += 1;
      if (await matches(input.catalog, phrase, input.model)) {
        tally.correct += 1;
        correct += 1;
      }
    }
    byIntent[phrase.id] = tally;
  }
  return {
    mode: input.live ? "live" : "fixture",
    live: input.live,
    reason: input.reason,
    requests,
    correct,
    rate: requests === 0 ? 0 : correct / requests,
    byIntent,
  };
}

async function matches(catalog: IntentCatalog, phrase: Phrase, model: ModelClient | undefined): Promise<boolean> {
  const resolved = await resolveComponent(catalog, phrase.text, model);
  return resolved?.component === phrase.component;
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
  const catalog = loadCatalog(catalogFile());
  const live = liveModel();
  const measurement = await runMeasurement({
    catalog,
    repeats: 7,
    model: live ?? fixtureModel(catalog),
    live: live !== undefined,
    reason: live === undefined ? fixtureReason() : "The configured OpenAI-compatible endpoint was called.",
  });
  process.stdout.write(`${JSON.stringify(measurement, null, 2)}\n`);
}

if (isDirectRun()) {
  main().catch(() => {
    process.stderr.write("Fix: the graphical measurement could not be run.\n");
    process.exit(1);
  });
}

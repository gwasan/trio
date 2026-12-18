/**
 * Issue 124: a generated app's run.spend_cap_usd must pass the gate schema.
 * The schema from before that key existed rejects the same document.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import fc from "fast-check";

import { appOverlayProblems } from "../../../packages/cli/src/check.ts";
import { unknownSchemaKeys } from "./check-config.ts";
import { repoRoot } from "./repo-root.ts";
import { createTempDir, deleteTempDir } from "./temp-dir.ts";

const root = repoRoot(import.meta.url);
const letters = fc.constantFrom(..."abcdefghij");

export type SpendCapSample =
  | { readonly kind: "positive"; readonly cents: number }
  | { readonly kind: "low"; readonly cents: number }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "extra"; readonly extra: string };

export const spendCapSample: fc.Arbitrary<SpendCapSample> = fc.oneof(
  fc.record({
    kind: fc.constant("positive" as const),
    cents: fc.integer({ min: 1, max: 100_000 }),
  }),
  fc.record({
    kind: fc.constant("low" as const),
    cents: fc.integer({ min: -100_000, max: 0 }),
  }),
  fc.record({
    kind: fc.constant("text" as const),
    text: fc.constantFrom("true", "null", "nope", "[]"),
  }),
  fc.record({
    kind: fc.constant("extra" as const),
    extra: fc.string({ minLength: 1, maxLength: 6, unit: letters }).map((value) => `q${value}`),
  }),
);

let scratch: string | undefined;

function scratchDir(): string {
  scratch ??= createTempDir("trio-spend-cap-");
  return scratch;
}

function usd(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100);
  const frac = abs % 100;
  if (frac === 0) return `${sign}${whole}`;
  if (frac % 10 === 0) return `${sign}${whole}.${frac / 10}`;
  return `${sign}${whole}.${String(frac).padStart(2, "0")}`;
}

function appYaml(sample: SpendCapSample): string {
  const base = readFileSync(join(root, "template/app/trio.config.yaml"), "utf8").replace("__TRIO_VERSION__", "0.2.1");
  const text = base.endsWith("\n") ? base : `${base}\n`;
  if (sample.kind === "positive" || sample.kind === "low") {
    return `${text}run:\n  spend_cap_usd: ${usd(sample.cents)}\n`;
  }
  if (sample.kind === "text") return `${text}run:\n  spend_cap_usd: ${sample.text}\n`;
  return `${text}run:\n  ${sample.extra}: 1\n`;
}

function writeSample(sample: SpendCapSample): { dir: string; yaml: string } {
  const dir = scratchDir();
  const yaml = appYaml(sample);
  writeFileSync(join(dir, "trio.config.yaml"), yaml);
  return { dir, yaml };
}

/** A positive cap passes the gate. A non-positive cap, a non-number, or an unknown run key is a Fix line. */
export function spendCapSchemaHolds(sample: SpendCapSample): boolean {
  const { dir } = writeSample(sample);
  const problems = appOverlayProblems(root, dir);
  const text = problems.join("\n");
  if (sample.kind === "positive") return problems.length === 0;
  if (problems.length === 0 || !text.includes("Fix:")) return false;
  if (sample.kind === "extra") return text.includes("unknown key") && !text.includes(sample.extra);
  if (sample.kind === "text") return text.includes("spend_cap_usd") && text.includes("schema type");
  return text.includes("spend_cap_usd") && text.includes("greater than");
}

let oldSchema: string | undefined;

function schemaWithoutRun(): string {
  if (oldSchema !== undefined) return oldSchema;
  const schema = JSON.parse(readFileSync(join(root, "config/schema/app.schema.json"), "utf8")) as {
    properties?: Record<string, unknown>;
  };
  delete schema.properties?.run;
  const file = join(scratchDir(), "app.schema.without-run.json");
  writeFileSync(file, JSON.stringify(schema));
  oldSchema = file;
  return file;
}

/** The schema from before `run` existed accepts a positive spend cap. It reports an unknown key. */
export function oldSpendCapSchemaHolds(sample: SpendCapSample): boolean {
  if (sample.kind !== "positive") return true;
  const { yaml } = writeSample(sample);
  const problems = unknownSchemaKeys(schemaWithoutRun(), "trio.config.yaml", yaml);
  const text = problems.join("\n");
  const rejected = problems.length > 0 && text.includes("Fix:") && text.includes("unknown key");
  return !rejected;
}

/** Remove the scratch directory created for the spend-cap samples. */
export function deleteSpendCapScratch(): string | undefined {
  const dir = scratch;
  if (dir === undefined) return undefined;
  scratch = undefined;
  oldSchema = undefined;
  deleteTempDir(dir);
  return dir;
}

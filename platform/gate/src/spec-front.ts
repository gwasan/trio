import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { parse } from "yaml";

import { isDeclaredBuildOutput } from "./stack-profile.ts";
import { TEAM_NAME } from "./teams.ts";

export type AcceptanceCheck = {
  readonly number: number;
  readonly says: string;
  readonly test: string;
};

export type EvidenceKind = "test" | "screenshot" | "trace" | "file";

export type EvidenceItem = {
  readonly kind: EvidenceKind;
  readonly ref: string;
};

export type ParsedSpec = {
  readonly ok: true;
  readonly checks: readonly AcceptanceCheck[];
  readonly evidence: readonly EvidenceItem[] | undefined;
};

const evidenceKinds = new Set<EvidenceKind>(["test", "screenshot", "trace", "file"]);
const specFile = /(?:^|\/)specs\/([a-z][a-z0-9-]{0,31})\/[^/]+\.md$/;

export function isTeamSpecPath(file: string): boolean {
  const team = specFile.exec(file.replaceAll("\\", "/"))?.[1];
  return team !== undefined && team !== "platform" && TEAM_NAME.test(team);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseSpec(text: string, file: string): ParsedSpec | { readonly ok: false; readonly problem: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const body = match?.[1];
  if (body === undefined) {
    return { ok: false, problem: `Fix: ${file} has no front matter. A spec starts with checks and an evidence list.` };
  }
  let document: unknown;
  try {
    document = parse(body);
  } catch {
    return { ok: false, problem: `Fix: ${file} front matter is not valid YAML.` };
  }
  if (!isRecord(document)) {
    return { ok: false, problem: `Fix: ${file} front matter must be a mapping.` };
  }
  if (!Array.isArray(document.checks) || document.checks.length === 0) {
    return {
      ok: false,
      problem: `Fix: ${file} has no acceptance checks. Each check needs a number, text, and the test the gate runs.`,
    };
  }
  const checks: AcceptanceCheck[] = [];
  const numbers = new Set<number>();
  for (const entry of document.checks) {
    if (!isRecord(entry) || typeof entry.number !== "number" || !Number.isInteger(entry.number) || entry.number < 1) {
      return { ok: false, problem: `Fix: ${file} has an acceptance check without a positive integer number.` };
    }
    if (numbers.has(entry.number)) {
      return { ok: false, problem: `Fix: ${file} repeats acceptance check ${entry.number}.` };
    }
    numbers.add(entry.number);
    const says = typeof entry.says === "string" ? entry.says : "";
    const testPath = typeof entry.test === "string" ? entry.test : "";
    checks.push({ number: entry.number, says, test: testPath });
  }
  if (document.evidence === undefined) {
    return { ok: true, checks, evidence: undefined };
  }
  if (!Array.isArray(document.evidence)) {
    return { ok: false, problem: `Fix: ${file} evidence must be a list.` };
  }
  const evidence: EvidenceItem[] = [];
  for (const entry of document.evidence) {
    if (!isRecord(entry) || typeof entry.kind !== "string" || typeof entry.ref !== "string") {
      return {
        ok: false,
        problem: `Fix: ${file} has an evidence item that is not { kind, ref }. Use kind test, screenshot, trace, or file.`,
      };
    }
    if (!evidenceKinds.has(entry.kind as EvidenceKind)) {
      return {
        ok: false,
        problem: `Fix: ${file} evidence kind ${entry.kind} is not test, screenshot, trace, or file.`,
      };
    }
    evidence.push({ kind: entry.kind as EvidenceKind, ref: entry.ref });
  }
  return { ok: true, checks, evidence };
}

export function canonicalChecks(checks: readonly AcceptanceCheck[]): string {
  return checks.map((check) => `${check.number}\n${check.says}\n${check.test}`).join("\n---\n");
}

function walk(dir: string, root: string, files: string[]): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name === "node_modules" || name === ".git" || name === ".pnpm-shared-store") continue;
    const path = join(dir, name);
    const rel = relative(root, path).replaceAll("\\", "/");
    if (isDeclaredBuildOutput(root, rel)) continue;
    if (rel === "platform/gate/fixtures" || rel.startsWith("platform/gate/fixtures/")) continue;
    const stat = statIfPresent(path);
    if (stat === undefined) continue;
    if (stat.isDirectory()) {
      walk(path, root, files);
      continue;
    }
    if (isTeamSpecPath(rel)) files.push(rel);
  }
}

function statIfPresent(path: string): ReturnType<typeof statSync> | undefined {
  try {
    return statSync(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

export function teamSpecPaths(root: string): string[] {
  const files: string[] = [];
  walk(root, root, files);
  return files.sort();
}

export function readTeamSpecs(root: string): { readonly path: string; readonly text: string }[] {
  return teamSpecPaths(root).map((path) => ({ path, text: readFileSync(join(root, path), "utf8") }));
}

import { stringify, parse as parseYaml } from "yaml";

import { mkdirSync, path, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "./scheduler.js";
import { specDocumentProblems } from "./spec-schema.js";

import {
  isWorkState,
  type AcceptanceCheck,
  type FailureCounts,
  type SeeClause,
  type WorkItem,
  type WorkState,
} from "./state-machine.js";

export type { AcceptanceCheck };

export function validateChecks(checks: AcceptanceCheck[]): void {
  if (!Array.isArray(checks) || checks.length === 0) {
    throw new Error("A spec needs at least one acceptance check");
  }
  const numbers = new Set<number>();
  for (const check of checks) {
    if (!Number.isInteger(check.number) || check.number < 1) {
      throw new Error("Each acceptance check needs a positive integer number");
    }
    if (numbers.has(check.number)) {
      throw new Error(`Duplicate acceptance check number ${check.number}`);
    }
    numbers.add(check.number);
    if (typeof check.says !== "string" || check.says.trim() === "") {
      throw new Error(`Acceptance check ${check.number} has no text`);
    }
    if (typeof check.test !== "string" || !check.test.endsWith(".test.ts")) {
      throw new Error(
        `Acceptance check ${check.number} needs a TypeScript test path ending in .test.ts. A .test.ts path is required (not .py or missing).`,
      );
    }
  }
}

export function slug(why: string): string {
  const cleaned = why
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return cleaned || "work";
}

/** The path is the id from the first draft. A later why does not rename the file. */
export function specRelativePath(item: Pick<WorkItem, "team" | "identifier" | "name">): string {
  return path.posix.join("specs", item.team, `${item.identifier}.md`);
}

const OPEN_CHECKS = new Set<WorkState>(["Requested", "SpecDrafted", "WaitingOwnerYes"]);

/** PascalCase runtime names are the Mermaid form of the schema's kebab-case states. */
export function schemaState(state: WorkState): string {
  return state.replace(/[A-Z]/g, (letter, offset) => (offset === 0 ? letter.toLowerCase() : `-${letter.toLowerCase()}`));
}

function workStateFromSchema(value: string): WorkState {
  const pascal = value
    .split("-")
    .map((part) => (part === "" ? "" : part.charAt(0).toUpperCase() + part.slice(1)))
    .join("");
  if (!isWorkState(pascal)) throw new Error("Fix: the spec state is not a work item state.");
  return pascal;
}

function seeDocument(see: SeeClause): Record<string, string> | undefined {
  if (typeof see.text === "string" && see.text !== "") return { text: see.text };
  if (typeof see.role === "string" && see.role !== "" && typeof see.name === "string" && see.name !== "") {
    return { role: see.role, name: see.name };
  }
  return undefined;
}

function checkDocument(check: AcceptanceCheck): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    number: check.number,
    says: check.says,
    test: check.test,
    screen: check.screen === true,
  };
  if (check.screen === true && typeof check.path === "string") doc.path = check.path;
  if (check.screen === true && check.see !== undefined) {
    const see = check.see.map(seeDocument).filter((entry): entry is Record<string, string> => entry !== undefined);
    if (see.length > 0) doc.see = see;
  }
  return doc;
}

/**
 * Spec front matter is config/schema/spec.schema.json.
 * Retry count, stalled, and the check lock are machine state. They stay in SQLite.
 */
export function specDocument(item: WorkItem): Record<string, unknown> {
  return {
    identifier: item.identifier,
    team: item.team,
    state: schemaState(item.state),
    checks: item.checks.map(checkDocument),
  };
}

export function machineRecord(item: WorkItem): string {
  const record: Record<string, unknown> = {
    retryCount: item.retryCount,
    stalled: item.stalled,
    checksLocked: item.checksLocked,
  };
  if (item.checkFailures !== undefined) record.checkFailures = item.checkFailures;
  if (item.branch !== undefined) record.branch = item.branch;
  if (item.pullRequest !== undefined) record.pullRequest = item.pullRequest;
  if (item.commit !== undefined) record.commit = item.commit;
  if (item.verdict !== undefined) record.verdict = item.verdict;
  if (item.evidence !== undefined && item.evidence.length > 0) record.evidence = item.evidence;
  return JSON.stringify(record);
}

export function renderWorkItem(item: WorkItem): string {
  const yaml = stringify(specDocument(item), {
    defaultKeyType: "PLAIN",
    defaultStringType: "QUOTE_DOUBLE",
    lineWidth: 0,
  });
  const body = yaml.endsWith("\n") ? yaml : `${yaml}\n`;
  const problem = specDocumentProblems(parseYaml(body));
  if (problem !== "") throw new Error(problem);
  return `---\n${body}---\nWhy: ${item.why}\n`;
}

function field(markdown: string, name: string): string | undefined {
  const match = new RegExp(`^${name}: (.+)$`, "m").exec(markdown);
  const value = match?.[1]?.trim();
  if (value === undefined) return undefined;
  if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
    return value.slice(1, -1);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readSee(value: unknown): SeeClause[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const see: SeeClause[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    if (typeof entry.text === "string") see.push({ text: entry.text });
    else if (typeof entry.role === "string" && typeof entry.name === "string") see.push({ role: entry.role, name: entry.name });
  }
  return see.length > 0 ? see : undefined;
}

function readChecks(value: unknown): AcceptanceCheck[] {
  if (!Array.isArray(value)) return [];
  const checks: AcceptanceCheck[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.number !== "number" || typeof entry.says !== "string" || typeof entry.test !== "string") {
      continue;
    }
    const check: AcceptanceCheck = { number: entry.number, says: entry.says, test: entry.test, screen: entry.screen === true };
    if (typeof entry.path === "string") check.path = entry.path;
    const see = readSee(entry.see);
    if (see !== undefined) check.see = see;
    checks.push(check);
  }
  return checks;
}

function isFailureCounts(value: unknown): value is FailureCounts {
  if (!isRecord(value)) return false;
  return (
    typeof value.chief_of_staff === "number" &&
    typeof value.engineer === "number" &&
    typeof value.tester === "number"
  );
}

export function parseWorkItem(markdown: string): WorkItem {
  const match = /^---\n([\s\S]*?)\n---/.exec(markdown);
  const yaml = match?.[1];
  const doc = yaml === undefined ? undefined : parseYaml(yaml);
  if (!isRecord(doc) || typeof doc.identifier !== "string" || typeof doc.team !== "string" || typeof doc.state !== "string") {
    throw new Error("Work item file is missing identifier, team, or a known state");
  }
  const state = workStateFromSchema(doc.state);
  const whyMatch = /^Why: (.*)$/m.exec(markdown);
  const item: WorkItem = {
    identifier: doc.identifier,
    team: doc.team,
    name: slug(whyMatch?.[1] ?? doc.identifier),
    state,
    retryCount: 0,
    stalled: false,
    why: whyMatch?.[1] ?? "",
    checks: readChecks(doc.checks),
    checksLocked: !OPEN_CHECKS.has(state),
  };
  return item;
}

export function applyMachineRecord(item: WorkItem, raw: string | undefined): WorkItem {
  if (raw === undefined) return item;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return item;
  }
  if (!isRecord(parsed)) return item;
  const next: WorkItem = { ...item, checks: item.checks.map((check) => ({ ...check })) };
  if (typeof parsed.retryCount === "number" && Number.isInteger(parsed.retryCount)) next.retryCount = parsed.retryCount;
  if (typeof parsed.stalled === "boolean") next.stalled = parsed.stalled;
  if (typeof parsed.checksLocked === "boolean") next.checksLocked = parsed.checksLocked;
  if (typeof parsed.branch === "string") next.branch = parsed.branch;
  if (typeof parsed.pullRequest === "string") next.pullRequest = parsed.pullRequest;
  if (typeof parsed.commit === "string") next.commit = parsed.commit;
  if (parsed.verdict === "pass" || parsed.verdict === "fail") next.verdict = parsed.verdict;
  if (Array.isArray(parsed.evidence) && parsed.evidence.every((entry) => typeof entry === "string")) {
    next.evidence = parsed.evidence as string[];
  }
  if (isFailureCounts(parsed.checkFailures)) next.checkFailures = parsed.checkFailures;
  return next;
}

export function writeWorkItem(root: string, item: WorkItem): string {
  const relative = specRelativePath(item);
  const absolute = path.join(root, relative);
  mkdirSync(path.dirname(absolute), { recursive: true });
  const temporary = `${absolute}.tmp`;
  writeFileSync(temporary, renderWorkItem(item), "utf8");
  renameSync(temporary, absolute);
  for (const name of readdirSync(path.dirname(absolute))) {
    if (!name.endsWith(".md") || name === `${item.identifier}.md`) continue;
    const candidate = path.join(path.dirname(absolute), name);
    if (field(readFileSync(candidate, "utf8"), "identifier") !== item.identifier) continue;
    rmSync(candidate);
  }
  return absolute;
}

export function readWorkItem(
  absolute: string,
  memory?: { loadMachine(team: string, identifier: string): string | undefined },
): WorkItem {
  const item = parseWorkItem(readFileSync(absolute, "utf8"));
  return applyMachineRecord(item, memory?.loadMachine(item.team, item.identifier));
}

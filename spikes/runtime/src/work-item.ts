import { mkdirSync, path, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "./scheduler.js";

import {
  isWorkState,
  type AcceptanceCheck,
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

export function renderWorkItem(item: WorkItem): string {
  const checks = item.checks
    .map(
      (check) =>
        `  - { number: ${check.number}, says: ${JSON.stringify(check.says)}, test: ${JSON.stringify(check.test)} }`,
    )
    .join("\n");
  const evidence = (item.evidence ?? []).map((entry) => `  - ${JSON.stringify(entry)}`).join("\n");
  return [
    "---",
    `identifier: ${item.identifier}`,
    `team: ${item.team}`,
    `state: ${item.state}`,
    `retry_count: ${item.retryCount}`,
    `stalled: ${item.stalled}`,
    `checks_locked: ${item.checksLocked}`,
    "checks:",
    checks,
    item.branch ? `branch: ${item.branch}` : "",
    item.pullRequest ? `pull_request: ${JSON.stringify(item.pullRequest)}` : "",
    item.commit ? `commit: ${item.commit}` : "",
    item.verdict ? `verdict: ${item.verdict}` : "",
    evidence ? "evidence:\n" + evidence : "",
    "---",
    `Why: ${item.why}`,
    "",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

function field(markdown: string, name: string): string | undefined {
  const match = new RegExp(`^${name}: (.+)$`, "m").exec(markdown);
  return match?.[1]?.trim();
}

export function parseWorkItem(markdown: string): WorkItem {
  const identifier = field(markdown, "identifier");
  const team = field(markdown, "team");
  const state = field(markdown, "state");
  if (!identifier || !team || !state || !isWorkState(state)) {
    throw new Error("Work item file is missing identifier, team, or a known state");
  }
  const checks: AcceptanceCheck[] = [];
  const checkPattern = /- \{ number: (\d+), says: (".*?"), test: (".*?") \}/g;
  for (const match of markdown.matchAll(checkPattern)) {
    const number = Number(match[1]);
    const says = JSON.parse(match[2] ?? "\"\"") as string;
    const test = JSON.parse(match[3] ?? "\"\"") as string;
    checks.push({ number, says, test });
  }
  const whyMatch = /^Why: (.+)$/m.exec(markdown);
  const retry = Number(field(markdown, "retry_count") ?? "0");
  const verdict = field(markdown, "verdict");
  const evidence: string[] = [];
  const evidencePattern = /^  - (".*")$/gm;
  if (markdown.includes("evidence:")) {
    const section = markdown.split("evidence:")[1]?.split("---")[0] ?? "";
    for (const match of section.matchAll(evidencePattern)) {
      evidence.push(JSON.parse(match[1] ?? "\"\"") as string);
    }
  }
  const item: WorkItem = {
    identifier,
    team,
    name: slug(whyMatch?.[1] ?? identifier),
    state: state as WorkState,
    retryCount: Number.isInteger(retry) ? retry : 0,
    stalled: field(markdown, "stalled") === "true",
    why: whyMatch?.[1] ?? "",
    checks,
    checksLocked: field(markdown, "checks_locked") === "true",
  };
  const branch = field(markdown, "branch");
  const pullRequest = field(markdown, "pull_request");
  const commit = field(markdown, "commit");
  if (branch) item.branch = branch;
  if (pullRequest) item.pullRequest = JSON.parse(pullRequest) as string;
  if (commit) item.commit = commit;
  if (verdict === "pass" || verdict === "fail") item.verdict = verdict;
  if (evidence.length > 0) item.evidence = evidence;
  return item;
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

export function readWorkItem(absolute: string): WorkItem {
  return parseWorkItem(readFileSync(absolute, "utf8"));
}

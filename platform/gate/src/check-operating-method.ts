import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { parse } from "yaml";

import { isDirectRun } from "./is-main.ts";
import { SYNC_WORKFLOW, vendoredProblems } from "./pstack.ts";
import { repoRoot } from "./repo-root.ts";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function syncWorkflowProblems(root: string): string[] {
  const file = join(root, SYNC_WORKFLOW);
  const fix = "Fix: " + SYNC_WORKFLOW + " must exist and run on the first day of every month with workflow_dispatch enabled.";
  if (!existsSync(file)) return [fix];
  try {
    const doc: unknown = parse(readFileSync(file, "utf8"));
    if (!record(doc) || !record(doc.on)) return [fix];
    const on = doc.on;
    if (!("workflow_dispatch" in on) || !Array.isArray(on.schedule) || on.schedule.length !== 1) return [fix];
    const schedule: unknown = on.schedule[0];
    if (!record(schedule) || typeof schedule.cron !== "string") return [fix];
    const fields = schedule.cron.trim().split(/\s+/);
    const [minute, hour, day, month, weekday] = fields;
    const numeric = (value: string | undefined, max: number): boolean =>
      value !== undefined && /^\d+$/.test(value) && Number(value) <= max;
    if (fields.length !== 5 || !numeric(minute, 59) || !numeric(hour, 23) || day !== "1" || month !== "*" || weekday !== "*") {
      return [fix];
    }
    return [];
  } catch {
    return [fix];
  }
}

export function decisionProblems(root: string): string[] {
  const dir = join(root, "docs/decisions");
  if (!existsSync(dir)) return ["Fix: docs/decisions/ is missing."];
  const problems: string[] = [];
  const files = readdirSync(dir).filter((name) => name.endsWith(".md")).sort();
  for (const required of ["0001-operating-method.md", "0002-dependency-pinning-and-sync.md"]) {
    if (!files.includes(required)) problems.push("Fix: docs/decisions/" + required + " is missing.");
  }
  for (const name of files) {
    const text = readFileSync(join(dir, name), "utf8");
    const sections = new Map<string, string>();
    let current: string | undefined;
    let fenced = false;
    for (const line of text.split(/\r?\n/)) {
      if (/^\s*(?:~{3}|\x60{3})/.test(line)) fenced = !fenced;
      const heading = !fenced ? /^(#{1,2})\s+(.+?)\s*$/.exec(line) : null;
      if (heading !== null) {
        current = heading[1] === "##" ? heading[2] : undefined;
        if (current !== undefined) sections.set(current, sections.get(current) ?? "");
      } else if (current !== undefined) {
        sections.set(current, (sections.get(current) ?? "") + line + "\n");
      }
    }
    for (const required of ["Date", "Decision", "Reason", "Sources"]) {
      const content = sections.get(required)?.replace(/<!--[\s\S]*?-->/g, "").trim() ?? "";
      if (content === "") {
        problems.push("Fix: docs/decisions/" + name + " needs a non-empty ## " + required + " section.");
      } else if (required === "Date") {
        const first = content.split(/\s+/)[0] ?? "";
        const parsed = new Date(first + "T00:00:00Z");
        if (!/^\d{4}-\d{2}-\d{2}$/.test(first) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== first) {
          problems.push("Fix: docs/decisions/" + name + " Date must start with a valid YYYY-MM-DD date.");
        }
      } else if (required === "Sources" && !/https?:\/\/\S+/.test(content)) {
        problems.push("Fix: docs/decisions/" + name + " Sources must contain at least one source link.");
      }
    }
  }
  return problems;
}

export function operatingMethodProblems(root: string): string[] {
  return [...vendoredProblems(root), ...syncWorkflowProblems(root), ...decisionProblems(root)];
}

if (isDirectRun(import.meta.url)) {
  const root = repoRoot(import.meta.url);
  const problems = operatingMethodProblems(root);
  if (problems.length === 0) console.log("operating-method: ok");
  else {
    for (const problem of problems) console.error(problem);
    process.exitCode = 1;
  }
}

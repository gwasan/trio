import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, relative } from "node:path";

import { REQUIRED_TEAMS } from "./teams.ts";

export type ScreenCheck = { readonly id: string; readonly spec: string };

export type EvidenceFile = { readonly path: string; readonly bytes: number };

export type BrowserEvidence = {
  readonly head: string;
  readonly checks: readonly ScreenCheck[];
  readonly report: unknown;
  readonly files: readonly EvidenceFile[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function screenChecksIn(text: string, spec: string): { checks: ScreenCheck[]; problems: string[] } {
  const visible = text.replace(/```[\s\S]*?```/g, "");
  const checks: ScreenCheck[] = [];
  const problems: string[] = [];
  for (const match of visible.matchAll(/-\s*\{([^{}]*)\}/g)) {
    const body = match[1] ?? "";
    if (!/\bscreen:\s*true\b/.test(body)) continue;
    const number = /\bnumber:\s*(\d+)\b/.exec(body);
    const value = number?.[1];
    if (value === undefined) {
      problems.push(
        `Fix: ${spec} has a screen-facing check with no number. Name the Playwright test AC<number>.`,
      );
      continue;
    }
    checks.push({ id: `AC${value}`, spec });
  }
  return { checks, problems };
}

function passedSpec(spec: Record<string, unknown>): boolean {
  const tests = Array.isArray(spec.tests) ? spec.tests : [];
  for (const testCase of tests) {
    if (!isRecord(testCase)) continue;
    const results = Array.isArray(testCase.results) ? testCase.results : [];
    for (const result of results) {
      if (isRecord(result) && result.status === "passed") return true;
    }
  }
  return false;
}

export function passedCheckIds(report: unknown): Set<string> {
  const ids = new Set<string>();
  const visit = (suite: unknown): void => {
    if (!isRecord(suite)) return;
    const specs = Array.isArray(suite.specs) ? suite.specs : [];
    for (const spec of specs) {
      if (!isRecord(spec) || typeof spec.title !== "string" || !/^AC\d+$/.test(spec.title)) continue;
      if (passedSpec(spec)) ids.add(spec.title);
    }
    const nested = Array.isArray(suite.suites) ? suite.suites : [];
    for (const child of nested) visit(child);
  };
  if (!isRecord(report)) return ids;
  const suites = Array.isArray(report.suites) ? report.suites : [];
  for (const suite of suites) visit(suite);
  return ids;
}

function namedEvidence(
  files: readonly EvidenceFile[],
  id: string,
  extension: "png" | "zip",
): { head: string; name: string; bytes: number }[] {
  const pattern = new RegExp(`(?:^|/)${id}-([0-9a-f]{40})\\.${extension}$`);
  const found: { head: string; name: string; bytes: number }[] = [];
  for (const file of files) {
    const path = file.path.replaceAll("\\", "/");
    const match = pattern.exec(path);
    const head = match?.[1];
    if (head === undefined) continue;
    const slash = path.lastIndexOf("/");
    found.push({ head, name: slash === -1 ? path : path.slice(slash + 1), bytes: file.bytes });
  }
  return found;
}

function evidenceProblem(
  files: readonly EvidenceFile[],
  id: string,
  head: string,
  extension: "png" | "zip",
  label: string,
): string | undefined {
  const present = namedEvidence(files, id, extension).filter((file) => file.bytes > 0);
  if (present.some((file) => file.head === head)) return undefined;
  const other = present.find((file) => file.head !== head);
  if (other !== undefined) {
    return `Fix: ${id} ${label} ${other.name} names commit ${other.head}, not ${head}.`;
  }
  return `Fix: ${id} has no ${label} for commit ${head}. Save ${id}-${head}.${extension}.`;
}

export function browserEvidenceProblems(input: BrowserEvidence): string[] {
  const problems: string[] = [];
  if (input.checks.length === 0) return problems;
  const passed = passedCheckIds(input.report);
  if (!isRecord(input.report)) {
    problems.push("Fix: the Playwright JSON report is missing. The gate cannot check browser evidence.");
  }
  for (const check of input.checks) {
    if (!passed.has(check.id)) {
      problems.push(
        `Fix: ${check.id} in ${check.spec} has no passing Playwright test. Name the test ${check.id}.`,
      );
    }
    const screenshot = evidenceProblem(input.files, check.id, input.head, "png", "screenshot");
    if (screenshot !== undefined) problems.push(screenshot);
    const trace = evidenceProblem(input.files, check.id, input.head, "zip", "trace");
    if (trace !== undefined) problems.push(trace);
  }
  return problems;
}

function gitHead(root: string): string {
  const result = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`Fix: git rev-parse HEAD failed. The browser evidence check fails closed.\n${result.stderr}`);
  }
  return result.stdout.trim();
}

function walkEvidence(root: string, dir: string, found: EvidenceFile[]): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) {
      walkEvidence(root, path, found);
      continue;
    }
    found.push({ path: relative(root, path).replaceAll("\\", "/"), bytes: stat.size });
  }
}

export function repoBrowserEvidenceProblems(root: string): string[] {
  const checks: ScreenCheck[] = [];
  const problems: string[] = [];
  for (const team of REQUIRED_TEAMS) {
    const dir = join(root, "specs", team);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (!name.toLowerCase().endsWith(".md")) continue;
      const spec = `specs/${team}/${name}`;
      const parsed = screenChecksIn(readFileSync(join(dir, name), "utf8"), spec);
      checks.push(...parsed.checks);
      problems.push(...parsed.problems);
    }
  }
  const reportPath = join(root, "test-results", "playwright.json");
  let report: unknown = null;
  if (existsSync(reportPath)) {
    try {
      report = JSON.parse(readFileSync(reportPath, "utf8")) as unknown;
    } catch (error) {
      const detail = error instanceof Error ? error.message : "unreadable";
      problems.push(`Fix: test-results/playwright.json is not JSON (${detail}).`);
    }
  }
  const files: EvidenceFile[] = [];
  walkEvidence(root, join(root, "test-results"), files);
  return [...problems, ...browserEvidenceProblems({ head: gitHead(root), checks, report, files })];
}

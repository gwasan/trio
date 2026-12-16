import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parse } from "yaml";

import { repoBrowserEvidenceProblems } from "./check-browser.ts";
import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";
import { createTempDir, deleteTempDir } from "./temp-dir.ts";

export type BrowserDriverName = "playwright" | "playwright-mcp";

export type BrowserRun = (root: string) => { readonly status: number; readonly output: string };

export function browserDriverFromYaml(text: string): BrowserDriverName {
  const document = parse(text) as { browser?: { driver?: unknown } } | null;
  const driver = document !== null && typeof document === "object" ? document.browser?.driver : undefined;
  if (driver !== "playwright" && driver !== "playwright-mcp") {
    throw new Error(`Fix: browser.driver must be playwright or playwright-mcp. Got ${String(driver)}.`);
  }
  return driver;
}

export function browserDriverArgs(driver: BrowserDriverName, root: string): readonly string[] {
  if (driver === "playwright") return ["pnpm", "exec", "playwright", "test"];
  const script = join(repoRoot(import.meta.url), "platform/gate/src/run-mcp.ts");
  return [process.execPath, "--experimental-strip-types", script, root];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function walkSuites(suites: readonly unknown[], problems: string[]): void {
  for (const suite of suites) {
    if (!isRecord(suite)) continue;
    const suiteFile = typeof suite.file === "string" ? suite.file : "";
    const specs = Array.isArray(suite.specs) ? suite.specs : [];
    for (const spec of specs) {
      if (!isRecord(spec)) continue;
      const file = typeof spec.file === "string" ? spec.file : suiteFile;
      const tests = Array.isArray(spec.tests) ? spec.tests : [];
      for (const testCase of tests) {
        if (!isRecord(testCase)) continue;
        const results = Array.isArray(testCase.results) ? testCase.results : [];
        for (const result of results) {
          if (!isRecord(result) || typeof result.retry !== "number" || result.retry <= 0) continue;
          problems.push(
            `Fix: ${file} ran with retry ${result.retry}. The gate sets Playwright retries to 0 and a test cannot raise that limit.`,
          );
        }
      }
    }
    if (Array.isArray(suite.suites)) walkSuites(suite.suites, problems);
  }
}

export function playwrightRetryProblems(report: unknown): string[] {
  if (!isRecord(report)) {
    return ["Fix: the Playwright JSON report is missing. The gate cannot check retries."];
  }
  const problems: string[] = [];
  const config = isRecord(report.config) ? report.config : undefined;
  const projects = config !== undefined && Array.isArray(config.projects) ? config.projects : [];
  for (const project of projects) {
    if (!isRecord(project) || typeof project.retries !== "number" || project.retries <= 0) continue;
    const name = typeof project.name === "string" ? project.name : "unnamed";
    problems.push(
      `Fix: Playwright project ${name} reports retries ${project.retries}. The gate sets Playwright retries to 0.`,
    );
  }
  if (Array.isArray(report.suites)) walkSuites(report.suites, problems);
  return problems;
}

export function runPlaywright(
  args: readonly string[],
  cwd = repoRoot(import.meta.url),
  keepEvidence = false,
): { readonly status: number; readonly output: string } {
  const dir = createTempDir("trio-playwright-");
  try {
    const reportPath = join(dir, "report.json");
    const env = { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: reportPath };
    const command = ["exec", "playwright", "test", "--add-reporter=json"];
    if (!keepEvidence) command.push("--output", join(dir, "output"));
    command.push(...args);
    const result = spawnSync("pnpm", command, { cwd, encoding: "utf8", env });
    if (keepEvidence && existsSync(reportPath)) {
      mkdirSync(join(cwd, "test-results"), { recursive: true });
      copyFileSync(reportPath, join(cwd, "test-results", "playwright.json"));
    }
    const problems = existsSync(reportPath)
      ? playwrightRetryProblems(JSON.parse(readFileSync(reportPath, "utf8")) as unknown)
      : ["Fix: the Playwright run did not write a JSON report. The gate cannot check retries."];
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}\n${problems.join("\n")}\n`;
    const child = result.status ?? 1;
    if (problems.length === 0) return { status: child, output };
    return { status: child === 0 ? 1 : child, output };
  } finally {
    deleteTempDir(dir);
  }
}

export function runPlaywrightMcp(root: string): { readonly status: number; readonly output: string } {
  const [command, ...args] = browserDriverArgs("playwright-mcp", root);
  if (command === undefined) {
    return { status: 1, output: "Fix: the playwright-mcp driver command is empty.\n" };
  }
  const result = spawnSync(command, args, { cwd: root, encoding: "utf8" });
  return { status: result.status ?? 1, output: `${result.stdout ?? ""}\n${result.stderr ?? ""}` };
}

export function runBrowserEvidence(
  root: string,
  runners: Record<BrowserDriverName, BrowserRun> = {
    playwright: (dir) => runPlaywright([], dir, true),
    "playwright-mcp": runPlaywrightMcp,
  },
): { readonly status: number; readonly output: string } {
  const driver = browserDriverFromYaml(readFileSync(join(root, "config/base.yaml"), "utf8"));
  return runners[driver](root);
}

if (isDirectRun(import.meta.url)) {
  const root = repoRoot(import.meta.url);
  const result = runBrowserEvidence(root);
  process.stdout.write(result.output);
  let evidence: string[] = [];
  try {
    evidence = repoBrowserEvidenceProblems(root);
  } catch (error) {
    const message = error instanceof Error ? error.message : "browser evidence check failed";
    evidence = [message.startsWith("Fix:") ? message : `Fix: ${message}`];
  }
  if (evidence.length > 0) process.stderr.write(`${evidence.join("\n")}\n`);
  if (result.status !== 0) process.exit(result.status);
  process.exit(evidence.length > 0 ? 1 : 0);
}

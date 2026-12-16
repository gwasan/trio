import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, relative } from "node:path";

import { parse } from "yaml";

import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";

export type SeeTarget =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "role"; readonly role: string; readonly name: string };

export type ScreenCheck = {
  readonly id: string;
  readonly spec: string;
  readonly path?: string;
  readonly see?: readonly SeeTarget[];
};

export type EvidenceMagic = "png" | "zip" | "other";

export type EvidenceFile = {
  readonly path: string;
  readonly bytes: number;
  readonly magic?: EvidenceMagic;
};

export type BrowserEvidence = {
  readonly head: string;
  readonly checks: readonly ScreenCheck[];
  readonly report: unknown;
  readonly files: readonly EvidenceFile[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const recordedExtensions = new Set(["png", "zip"]);

function seeTargets(value: unknown): SeeTarget[] {
  if (!Array.isArray(value)) return [];
  const targets: SeeTarget[] = [];
  for (const item of value) {
    if (typeof item === "string" && item !== "") {
      targets.push({ kind: "text", text: item });
      continue;
    }
    if (!isRecord(item)) continue;
    if (typeof item.text === "string" && item.text !== "") {
      targets.push({ kind: "text", text: item.text });
      continue;
    }
    if (typeof item.role === "string" && typeof item.name === "string" && item.role !== "" && item.name !== "") {
      targets.push({ kind: "role", role: item.role, name: item.name });
    }
  }
  return targets;
}

function checkFromRecord(item: unknown, spec: string, problems: string[]): ScreenCheck | undefined {
  if (!isRecord(item) || item.screen !== true) return undefined;
  const number = item.number;
  if (typeof number !== "number" || !Number.isInteger(number)) {
    problems.push(`Fix: ${spec} has a screen-facing check with no number. Name the Playwright test AC<number>.`);
    return undefined;
  }
  const see = seeTargets(item.see);
  return {
    id: `AC${number}`,
    spec,
    ...(typeof item.path === "string" && item.path !== "" ? { path: item.path } : {}),
    ...(see.length > 0 ? { see } : {}),
  };
}

function frontMatterChecks(text: string, spec: string, problems: string[]): ScreenCheck[] {
  if (!text.startsWith("---\n")) return [];
  const end = text.indexOf("\n---", 4);
  if (end < 0) return [];
  const document = parse(text.slice(4, end)) as unknown;
  if (!isRecord(document) || !Array.isArray(document.checks)) return [];
  const checks: ScreenCheck[] = [];
  for (const item of document.checks) {
    const check = checkFromRecord(item, spec, problems);
    if (check !== undefined) checks.push(check);
  }
  return checks;
}

export function screenChecksIn(text: string, spec: string): { checks: ScreenCheck[]; problems: string[] } {
  const problems: string[] = [];
  const checks = frontMatterChecks(text, spec, problems);
  const seen = new Set(checks.map((check) => check.id));
  const body = text.startsWith("---\n") ? text.slice(text.indexOf("\n---", 4) + 4) : text;
  const visible = body.replace(/```[\s\S]*?```/g, "");
  for (const match of visible.matchAll(/-\s*\{([^{}]*)\}/g)) {
    const entry = match[1] ?? "";
    if (!/\bscreen:\s*true\b/.test(entry)) continue;
    const number = /\bnumber:\s*(\d+)\b/.exec(entry);
    const value = number?.[1];
    if (value === undefined) {
      problems.push(`Fix: ${spec} has a screen-facing check with no number. Name the Playwright test AC<number>.`);
      continue;
    }
    const id = `AC${value}`;
    if (seen.has(id)) continue;
    seen.add(id);
    checks.push({ id, spec });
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

export function evidenceMagic(header: Buffer): EvidenceMagic {
  if (
    header.length >= 8 &&
    header[0] === 0x89 &&
    header[1] === 0x50 &&
    header[2] === 0x4e &&
    header[3] === 0x47 &&
    header[4] === 0x0d &&
    header[5] === 0x0a &&
    header[6] === 0x1a &&
    header[7] === 0x0a
  ) {
    return "png";
  }
  if (
    header.length >= 4 &&
    header[0] === 0x50 &&
    header[1] === 0x4b &&
    ((header[2] === 0x03 && header[3] === 0x04) ||
      (header[2] === 0x05 && header[3] === 0x06) ||
      (header[2] === 0x07 && header[3] === 0x08))
  ) {
    return "zip";
  }
  return "other";
}

function namedEvidence(
  files: readonly EvidenceFile[],
  id: string,
  extension: "png" | "zip",
): { head: string; name: string; bytes: number; magic?: EvidenceMagic }[] {
  const pattern = new RegExp(`(?:^|/)${id}-([0-9a-f]{40})\\.${extension}$`);
  const found: { head: string; name: string; bytes: number; magic?: EvidenceMagic }[] = [];
  for (const file of files) {
    const path = file.path.replaceAll("\\", "/");
    const match = pattern.exec(path);
    const head = match?.[1];
    if (head === undefined) continue;
    const slash = path.lastIndexOf("/");
    found.push({
      head,
      name: slash === -1 ? path : path.slice(slash + 1),
      bytes: file.bytes,
      ...(file.magic !== undefined ? { magic: file.magic } : {}),
    });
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
  const named = namedEvidence(files, id, extension);
  const matching = named.filter((file) => file.head === head && file.bytes > 0);
  const good = matching.filter((file) => file.magic === extension);
  if (good.length > 0) return undefined;
  const fake = matching.find((file) => file.magic !== undefined && file.magic !== extension);
  if (fake !== undefined) {
    const kind = extension === "png" ? "PNG" : "zip";
    return `Fix: ${id} ${label} ${fake.name} is not a ${kind} file.`;
  }
  const unread = matching.find((file) => file.magic === undefined);
  if (unread !== undefined) {
    return `Fix: ${id} ${label} ${unread.name} has no magic bytes. Read the file header.`;
  }
  const other = named.find((file) => file.bytes > 0 && file.head !== head);
  if (other !== undefined) {
    return `Fix: ${id} ${label} ${other.name} names commit ${other.head}, not ${head}.`;
  }
  return `Fix: ${id} has no ${label} for commit ${head}. Save ${id}-${head}.${extension}.`;
}

function unrecordedProblem(files: readonly EvidenceFile[], id: string): string | undefined {
  const pattern = new RegExp(`(?:^|/)${id}-[0-9a-f]{40}\\.([a-z0-9]+)$`);
  for (const file of files) {
    if (file.bytes <= 0) continue;
    const path = file.path.replaceAll("\\", "/");
    const match = pattern.exec(path);
    const extension = match?.[1];
    if (extension === undefined || recordedExtensions.has(extension)) continue;
    const slash = path.lastIndexOf("/");
    const name = slash === -1 ? path : path.slice(slash + 1);
    return `Fix: ${id} evidence ${name} is not a recorded file type. Save a png screenshot and a zip trace.`;
  }
  return undefined;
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
    const unrecorded = unrecordedProblem(input.files, check.id);
    if (unrecorded !== undefined) problems.push(unrecorded);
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

function fileMagic(path: string): EvidenceMagic {
  const fd = openSync(path, "r");
  try {
    const header = Buffer.alloc(8);
    const read = readSync(fd, header, 0, header.length, 0);
    return evidenceMagic(header.subarray(0, read));
  } finally {
    closeSync(fd);
  }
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
    found.push({
      path: relative(root, path).replaceAll("\\", "/"),
      bytes: stat.size,
      magic: fileMagic(path),
    });
  }
}

export function specDirectories(root: string): { readonly dir: string; readonly prefix: string }[] {
  const found: { dir: string; prefix: string }[] = [];
  for (const prefix of ["specs", "template/fixtures/demo/specs"]) {
    const dir = join(root, prefix);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      const teamDir = join(dir, name);
      if (!statSync(teamDir).isDirectory()) continue;
      found.push({ dir: teamDir, prefix: `${prefix}/${name}` });
    }
  }
  return found;
}

export function repoScreenChecks(root: string): { readonly checks: ScreenCheck[]; readonly problems: string[] } {
  const checks: ScreenCheck[] = [];
  const problems: string[] = [];
  for (const team of specDirectories(root)) {
    for (const name of readdirSync(team.dir)) {
      if (!name.toLowerCase().endsWith(".md")) continue;
      const spec = `${team.prefix}/${name}`;
      const parsed = screenChecksIn(readFileSync(join(team.dir, name), "utf8"), spec);
      checks.push(...parsed.checks);
      problems.push(...parsed.problems);
    }
  }
  return { checks, problems };
}

export function repoBrowserEvidenceProblems(root: string): string[] {
  const { checks, problems } = repoScreenChecks(root);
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

if (isDirectRun(import.meta.url)) {
  let problems: string[] = [];
  try {
    problems = repoBrowserEvidenceProblems(repoRoot(import.meta.url));
  } catch (error) {
    const message = error instanceof Error ? error.message : "browser evidence check failed";
    problems = [message.startsWith("Fix:") ? message : `Fix: ${message}`];
  }
  if (problems.length === 0) {
    console.log("browser-evidence: ok");
  } else {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
}

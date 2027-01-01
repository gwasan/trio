import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { evidenceBytesMatch } from "../../gate/src/check-named-evidence.ts";
import { acceptancePlanFromGoal, excludedReport, type AcceptancePlan } from "./acceptance-ids.ts";
import { checkoutPath } from "./config.ts";

import { freePort } from "./product-gate.ts";
import type { TargetRepo } from "./schema.ts";

export type ProofShot = {
  readonly criterion: string;
  readonly journey: string;
  readonly passed: boolean;
  readonly desktop: string;
  readonly mobile: string;
  readonly trace: string;
};

export type ProofManifest = {
  readonly commit: string;
  readonly commits: Readonly<Record<string, string>>;
  readonly criteria: readonly string[];
  readonly recording: string;
  readonly shots: readonly ProofShot[];
  readonly files: Readonly<Record<string, string>>;
  readonly waived?: readonly { readonly rule: string; readonly reason: string }[];
  readonly excluded?: readonly { readonly criterion: string; readonly text: string; readonly reason: string }[];
  readonly scoring?: ProofScoring;
};

export type ProofScoring = {
  readonly failToPass: { readonly ok: boolean; readonly journeys: readonly { readonly criterion: string; readonly journey: string; readonly passed: boolean }[] };
  readonly passToPass: { readonly ok: boolean; readonly base: string; readonly tests: readonly { readonly file: string; readonly title: string; readonly passed: boolean }[]; readonly removed: readonly string[] };
};

export type ProofResult = {
  readonly ok: boolean;
  readonly detail: string;
  readonly manifest?: ProofManifest;
};

const DESKTOP = { width: 1280, height: 800 };
const MOBILE = { width: 390, height: 844 };

export function proofDirectory(teamDir: string, commit: string): string {
  return join(teamDir, "proof", commit);
}

function gitHead(dir: string): string {
  const result = spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : "";
}

function sha256(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function isPng(file: string): boolean {
  return existsSync(file) && statSync(file).size > 0 && evidenceBytesMatch("screenshot", readFileSync(file));
}

function isZip(file: string): boolean {
  return existsSync(file) && statSync(file).size > 0 && evidenceBytesMatch("trace", readFileSync(file));
}

function appDirectories(checkout: string): string[] {
  const apps = join(checkout, "apps");
  if (!existsSync(apps)) return [];
  return readdirSync(apps)
    .sort()
    .map((name) => join(apps, name))
    .filter((dir) => statSync(dir).isDirectory());
}

function siblingApp(checkout: string, suffix: string, exclude: string | undefined): string | undefined {
  for (const dir of appDirectories(checkout)) {
    if (dir === exclude || !dir.endsWith(suffix)) continue;
    if (!existsSync(join(dir, "package.json"))) continue;
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { scripts?: { start?: unknown } };
      if (typeof pkg.scripts?.start === "string" && pkg.scripts.start.trim() !== "") return dir;
    } catch {
      continue;
    }
  }
  return undefined;
}

function appRoot(checkout: string): string | undefined {
  if (!existsSync(checkout)) return undefined;
  const candidates = [checkout, join(checkout, "apps/web"), join(checkout, "apps/api"), ...appDirectories(checkout).filter((dir) => dir.endsWith("-web")), ...appDirectories(checkout).filter((dir) => !dir.endsWith("-web"))];
  for (const dir of candidates) {
    if (!existsSync(join(dir, "package.json"))) continue;
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { scripts?: { start?: unknown } };
      if (typeof pkg.scripts?.start === "string" && pkg.scripts.start.trim() !== "") return dir;
    } catch {
      continue;
    }
  }
  return undefined;
}

function startApp(dir: string, port: number, extra: NodeJS.ProcessEnv): ChildProcess {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra, PORT: String(port), HOSTNAME: "127.0.0.1" };
  delete env.NODE_ENV;
  return spawn("npm", ["start"], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
}

function stopApp(child: ChildProcess | undefined): void {
  if (child?.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      return;
    }
  }
}

async function waitFor(url: string, ms: number): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < ms) {
    try {
      const response = await fetch(url, { redirect: "manual" });
      if (response.status > 0 && response.status < 500) return true;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  }
  return false;
}

function ensureDependencies(dir: string): void {
  if (existsSync(join(dir, "node_modules"))) return;
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { dependencies?: object; devDependencies?: object };
    if (Object.keys(pkg.dependencies ?? {}).length === 0 && Object.keys(pkg.devDependencies ?? {}).length === 0) return;
  } catch {
    return;
  }
  const root = existsSync(join(dir, "../../package.json")) && dir.includes("/apps/") ? join(dir, "../..") : dir;
  if (existsSync(join(root, "node_modules"))) return;
  if (existsSync(join(root, "pnpm-lock.yaml"))) {
    spawnSync("pnpm", ["install", "--frozen-lockfile"], { cwd: root, encoding: "utf8", timeout: 300_000 });
    return;
  }
  spawnSync("npm", ["install", "--no-audit", "--no-fund"], { cwd: root, encoding: "utf8", timeout: 300_000 });
}

function packageRoot(dir: string): string {
  return existsSync(join(dir, "../../package.json")) && dir.includes("/apps/") ? join(dir, "../..") : dir;
}

function buildProblem(dir: string, label: string): string | undefined {
  const root = packageRoot(dir);
  let script = "";
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts?: { build?: unknown } };
    if (typeof pkg.scripts?.build === "string") script = pkg.scripts.build;
  } catch {
    return undefined;
  }
  if (script.trim() === "") return undefined;
  const command = existsSync(join(root, "pnpm-lock.yaml")) ? "pnpm" : "npm";
  const built = spawnSync(command, ["run", "build"], { cwd: root, encoding: "utf8", timeout: 600_000 });
  if (built.status === 0) return undefined;
  const tail = ((built.stdout ?? "") + (built.stderr ?? "")).trim().split("\n").slice(-8).join("\n");
  return "Fix: the " + label + " did not build from the recorded commit, so proof cannot start it.\n" + tail;
}

function descendants(pid: number): Set<number> {
  const found = new Set<number>([pid]);
  const listing = spawnSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" });
  const rows = listing.stdout.split("\n").map((line) => line.trim().split(/\s+/).map(Number));
  let grew = true;
  while (grew) {
    grew = false;
    for (const [child, parent] of rows) {
      if (child !== undefined && parent !== undefined && found.has(parent) && !found.has(child)) {
        found.add(child);
        grew = true;
      }
    }
  }
  return found;
}

function procPortOwnerPids(port: number): number[] | undefined {
  if (process.platform !== "linux" || !existsSync("/proc/net/tcp")) return undefined;
  const sockets = new Set<string>();
  for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    if (!existsSync(table)) continue;
    for (const line of readFileSync(table, "utf8").split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/);
      const local = fields[1];
      if (local === undefined || fields[3] !== "0A" || fields[9] === undefined) continue;
      const localPort = Number.parseInt(local.split(":").at(-1) ?? "", 16);
      if (localPort === port) sockets.add("socket:[" + fields[9] + "]");
    }
  }
  const pids: number[] = [];
  if (sockets.size === 0) return pids;
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      for (const fd of readdirSync("/proc/" + entry + "/fd")) {
        try {
          if (sockets.has(readlinkSync("/proc/" + entry + "/fd/" + fd))) {
            pids.push(Number(entry));
            break;
          }
        } catch {
          continue;
        }
      }
    } catch {
      continue;
    }
  }
  return pids;
}

function portOwnerPids(port: number): number[] {
  const proc = procPortOwnerPids(port);
  if (proc !== undefined) return proc;
  const result = spawnSync("ss", ["-ltnpH", "sport = :" + String(port)], { encoding: "utf8" });
  const pids: number[] = [];
  for (const match of (result.stdout ?? "").matchAll(/pid=(\d+)/g)) pids.push(Number(match[1]));
  return pids;
}

export function doctorProblems(input: {
  readonly label: string;
  readonly child: ChildProcess;
  readonly port: number;
  readonly checkout: string;
  readonly commit: string;
  readonly url: string;
  readonly status: number;
}): string[] {
  const problems: string[] = [];
  if (input.child.exitCode !== null || input.child.pid === undefined) {
    problems.push("Fix: the " + input.label + " started for proof is not running.");
  }
  if (input.status < 200 || input.status >= 400) {
    problems.push("Fix: the " + input.label + " started for proof answered " + String(input.status) + ".");
  }
  const head = gitHead(input.checkout);
  if (input.commit !== "" && head !== input.commit) {
    problems.push("Fix: the " + input.label + " checkout is at " + head.slice(0, 12) + ", not the recorded commit " + input.commit.slice(0, 12) + ".");
  }
  const owners = portOwnerPids(input.port);
  const mine = input.child.pid === undefined ? new Set<number>() : descendants(input.child.pid);
  if (owners.length === 0 || !owners.some((pid) => mine.has(pid))) {
    problems.push("Fix: port " + String(input.port) + " is not owned by the " + input.label + " started for proof.");
  }
  return problems;
}

async function statusOf(url: string): Promise<number> {
  try {
    const response = await fetch(url, { redirect: "manual" });
    return response.status;
  } catch {
    return 0;
  }
}

function walk(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git" || name === ".next") continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
}

function criterionId(text: string): string | undefined {
  const match = /\bAC(\d+)\b/.exec(text);
  return match === null ? undefined : "AC" + match[1];
}

export { findJourneyById } from "./journey-match.ts";
import { findJourneyById, listPlaywrightJourneys, NO_BROWSER_APP_REASON, recordedBrowserApps } from "./journey-match.ts";

export function findJourney(checkout: string, criterion: string): { readonly file: string; readonly title: string } | undefined {
  const id = criterionId(criterion);
  if (id !== undefined) return findJourneyById(checkout, id);
  return undefined;
}

function playwrightDirectory(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  let dir = here;
  const candidates: string[] = [];
  while (true) {
    candidates.push(join(dir, "node_modules", "@playwright", "test"));
    if (dirname(dir) === dir) break;
    dir = dirname(dir);
  }
  for (const base of (process.env.NODE_PATH ?? "").split(":")) {
    if (base !== "") candidates.push(join(base, "@playwright", "test"));
  }
  const found = candidates.find((candidate) => existsSync(join(candidate, "package.json")));
  if (found === undefined) throw new Error("Fix: @playwright/test is not installed for proof capture.");
  return realpathSync(found);
}

function linkPlaywright(checkout: string): string | undefined {
  const target = join(checkout, "node_modules", "@playwright", "test");
  if (existsSync(target)) return undefined;
  const source = playwrightDirectory();
  const createdRoot = !existsSync(join(checkout, "node_modules"));
  mkdirSync(join(checkout, "node_modules", "@playwright"), { recursive: true });
  symlinkSync(source, target, "dir");
  return createdRoot ? join(checkout, "node_modules") : target;
}

function playwrightEnv(): NodeJS.ProcessEnv {
  const modules = dirname(dirname(playwrightDirectory()));
  const existing = process.env.NODE_PATH;
  return { ...process.env, NODE_PATH: existing === undefined || existing === "" ? modules : existing + ":" + modules };
}

function checkoutPlaywrightCli(checkout: string, journeyFile: string): string {
  let dir = dirname(join(checkout, journeyFile));
  while (true) {
    const candidate = join(dir, "node_modules", "@playwright", "test", "cli.js");
    if (existsSync(candidate)) return candidate;
    if (dir === checkout || dirname(dir) === dir) break;
    dir = dirname(dir);
  }
  const root = join(checkout, "node_modules", "@playwright", "test", "cli.js");
  if (existsSync(root)) return root;
  return playwrightCli();
}

function playwrightCli(): string {
  return join(playwrightDirectory(), "cli.js");
}

function collectFiles(dir: string, suffix: string): string[] {
  const files: string[] = [];
  walk(dir, files);
  return files.filter((file) => file.endsWith(suffix)).sort();
}

function writeConfig(dir: string, testDir: string, baseURL: string): string {
  const config = join(dir, "playwright.proof.config.mjs");
  const text = [
    "export default {",
    "  testDir: " + JSON.stringify(testDir) + ",",
    "  outputDir: " + JSON.stringify(join(dir, "results")) + ",",
    "  retries: 0,",
    "  reporter: [['json', { outputFile: " + JSON.stringify(join(dir, "report.json")) + " }]],",
    "  use: { baseURL: " + JSON.stringify(baseURL) + ", video: 'on', trace: 'on', screenshot: 'on' },",
    "  projects: [",
    "    { name: 'desktop-1280', use: { viewport: { width: " + String(DESKTOP.width) + ", height: " + String(DESKTOP.height) + " } } },",
    "    { name: 'mobile-390', use: { viewport: { width: " + String(MOBILE.width) + ", height: " + String(MOBILE.height) + " } } },",
    "  ],",
    "};",
    "",
  ].join("\n");
  writeFileSync(config, text);
  return config;
}

function reportPassed(reportPath: string, project: string): boolean {
  if (!existsSync(reportPath)) return false;
  const report = JSON.parse(readFileSync(reportPath, "utf8")) as { suites?: unknown[]; stats?: { unexpected?: number; expected?: number } };
  const seen: { project: string; status: string }[] = [];
  const visit = (suite: unknown): void => {
    if (typeof suite !== "object" || suite === null) return;
    const record = suite as { suites?: unknown[]; specs?: { tests?: { projectName?: string; status?: string; results?: { status?: string }[] }[] }[] };
    for (const spec of record.specs ?? []) {
      for (const test of spec.tests ?? []) {
        const status = test.results?.at(-1)?.status ?? test.status ?? "";
        seen.push({ project: test.projectName ?? "", status });
      }
    }
    for (const child of record.suites ?? []) visit(child);
  };
  for (const suite of report.suites ?? []) visit(suite);
  const mine = seen.filter((item) => item.project === project || item.project === project + (project === "desktop" ? "-1280" : "-390"));
  return mine.length > 0 && mine.every((item) => item.status === "passed" || item.status === "expected");
}

export function proofProblems(input: {
  readonly teamDir: string;
  readonly commit: string;
  readonly criteria: readonly string[];
  readonly checkouts?: readonly { readonly repo: string; readonly dir: string }[];
}): string[] {
  const problems: string[] = [];
  if (input.commit === "") return ["Fix: no commit was recorded, so there is no proof to check."];
  const dir = proofDirectory(input.teamDir, input.commit);
  const manifestPath = join(dir, "manifest.json");
  if (!existsSync(manifestPath)) return ["Fix: no proof from the running app exists for commit " + input.commit.slice(0, 12) + "."];
  let manifest: ProofManifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as ProofManifest;
  } catch {
    return ["Fix: the proof manifest for commit " + input.commit.slice(0, 12) + " cannot be read."];
  }
  if (manifest.commit !== input.commit) {
    problems.push("Fix: the proof is for commit " + String(manifest.commit).slice(0, 12) + ", not " + input.commit.slice(0, 12) + ".");
  }
  for (const checkout of input.checkouts ?? []) {
    const recorded = manifest.commits?.[checkout.repo];
    const head = gitHead(checkout.dir);
    if (head === "") continue;
    if (recorded === undefined || recorded === "") {
      problems.push("Fix: the proof does not record the commit of " + checkout.repo + " being merged.");
    } else if (recorded !== head) {
      problems.push("Fix: the proof for " + checkout.repo + " is from commit " + recorded.slice(0, 12) + ", not the commit " + head.slice(0, 12) + " being merged.");
    }
  }
  if (/^[0-9a-f]{40}$/.test(input.commit)) {
    const recorded = Object.values(manifest.commits ?? {});
    if (recorded.length > 0 && !recorded.includes(input.commit)) {
      problems.push("Fix: the proof was captured from product commits that do not include the commit " + input.commit.slice(0, 12) + " being merged.");
    }
  }
  const browserExcluded = manifest.excluded ?? [];
  const noBrowser = browserExcluded.length > 0 && browserExcluded.every((item) => item.reason === NO_BROWSER_APP_REASON);
  if (noBrowser) {
    for (const checkout of input.checkouts ?? []) {
      if (manifest.commits !== undefined && manifest.commits[checkout.repo] === undefined) continue;
      const gitDir = spawnSync("git", ["-C", checkout.dir, "rev-parse", "--absolute-git-dir"], { encoding: "utf8" });
      const browserApps = recordedBrowserApps(checkout.dir, gitDir.status === 0 ? gitDir.stdout.trim() : undefined);
      if (browserApps.length > 0) problems.push("Fix: the delivery scope includes a browser app, so a browser journey is required.");
    }
    const excludedCriteria = new Set(browserExcluded.map((item) => item.criterion));
    const required = input.criteria.length > 0 ? input.criteria : browserExcluded.map((item) => item.criterion);
    for (const criterion of required) {
      if (!excludedCriteria.has(criterion)) problems.push("Fix: acceptance criterion has no journey proof: " + criterion);
    }
    return problems;
  }
  const recording = join(dir, manifest.recording || "journey.webm");
  if (!existsSync(recording) || statSync(recording).size === 0) {
    problems.push("Fix: the journey recording for commit " + input.commit.slice(0, 12) + " is missing.");
  } else if (manifest.files?.[manifest.recording] !== undefined && manifest.files[manifest.recording] !== sha256(recording)) {
    problems.push("Fix: the journey recording does not match the proof manifest.");
  }
  const criteria = input.criteria.length > 0 ? input.criteria : manifest.criteria;
  if (criteria.length === 0) problems.push("Fix: the proof names no acceptance criterion.");
  for (const criterion of criteria) {
    const shot = manifest.shots?.find((item) => item.criterion === criterion);
    if (shot === undefined) {
      problems.push("Fix: acceptance criterion has no journey proof: " + criterion);
      continue;
    }
    if (shot.journey === undefined || shot.journey === "") problems.push("Fix: acceptance criterion has no journey: " + criterion);
    if (shot.passed !== true) problems.push("Fix: the journey for this acceptance criterion did not pass: " + criterion);
  }
  if (manifest.scoring !== undefined) {
    if (manifest.scoring.failToPass.ok !== true) problems.push("Fix: fail-to-pass: an acceptance journey did not pass.");
    if (manifest.scoring.passToPass.ok !== true) {
      for (const file of manifest.scoring.passToPass.removed) problems.push("Fix: pass-to-pass: an existing test was removed: " + file);
      for (const test of manifest.scoring.passToPass.tests) {
        if (!test.passed) problems.push("Fix: pass-to-pass: an existing test did not pass: " + test.file + ": " + test.title);
      }
      if (manifest.scoring.passToPass.removed.length === 0 && manifest.scoring.passToPass.tests.every((test) => test.passed)) {
        problems.push("Fix: pass-to-pass: the existing tests did not pass.");
      }
    }
  }
  for (const criterion of criteria) {
    const shot = manifest.shots?.find((item) => item.criterion === criterion);
    if (shot === undefined) continue;
    if (!isPng(join(dir, shot.desktop))) problems.push("Fix: desktop screenshot is missing for: " + criterion);
    if (!isPng(join(dir, shot.mobile))) problems.push("Fix: 390px screenshot is missing for: " + criterion);
    if (!isZip(join(dir, shot.trace))) problems.push("Fix: the journey trace is missing for: " + criterion);
    for (const name of [shot.desktop, shot.mobile, shot.trace]) {
      const file = join(dir, name);
      const expected = manifest.files?.[name];
      if (expected !== undefined && existsSync(file) && expected !== sha256(file)) {
        problems.push("Fix: proof file " + name + " does not match the proof manifest.");
      }
    }
  }
  return problems;
}

function acceptanceFromCriteria(criteria: readonly string[]): AcceptancePlan {
  const ids = criteria.map((item) => criterionId(item)).filter((item): item is string => item !== undefined);
  if (ids.length === criteria.length && ids.length > 0) {
    return {
      userFacing: criteria.map((text, index) => ({ id: ids[index] ?? "AC" + String(index + 1), text, userFacing: true as const })),
      excluded: [],
    };
  }
  return acceptancePlanFromGoal(criteria[0] ?? "", criteria.slice(1));
}

const REFACTOR_WAIVER = "Waived test-change rule: the task is marked refactor-only, so a product source change without a test path change is allowed when the existing gate passes.";

function refactorOnlyMarked(teamDir: string, repos: readonly TargetRepo[], commit: string): boolean {
  if (commit === "") return false;
  for (const repo of repos) {
    const checkout = checkoutPath(teamDir, repo);
    const git = (args: string[]) => spawnSync("git", ["-C", checkout, ...args], { encoding: "utf8" });
    const base = git(["merge-base", "origin/" + repo.defaultBranch, commit]);
    if (base.status !== 0) continue;
    let from = base.stdout.trim();
    if (from === commit) from = commit + "^";
    const changed = git(["diff", "--name-only", from, commit, "--", ".trio-delivery"]);
    if (changed.status !== 0) continue;
    for (const name of changed.stdout.split("\n").filter((file) => file.endsWith(".json"))) {
      const shown = git(["show", commit + ":" + name]);
      if (shown.status !== 0) continue;
      try {
        const parsed = JSON.parse(shown.stdout) as { refactorOnly?: unknown };
        if (parsed.refactorOnly === true) return true;
      } catch {
        continue;
      }
    }
  }
  return false;
}

function withRefactorWaiver(teamDir: string, repos: readonly TargetRepo[], commit: string, result: ProofResult): ProofResult {
  if (!refactorOnlyMarked(teamDir, repos, commit)) return result;
  const waived = [{ rule: "test-change", reason: REFACTOR_WAIVER }];
  let manifest = result.manifest;
  if (manifest !== undefined) {
    manifest = { ...manifest, waived };
    writeFileSync(join(proofDirectory(teamDir, commit), "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  }
  return { ...result, detail: result.detail + "\n" + REFACTOR_WAIVER, ...(manifest === undefined ? {} : { manifest }) };
}


function gitText(dir: string, args: string[]): string {
  const result = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  return result.status === 0 ? String(result.stdout ?? "").trim() : "";
}

function proofBaseCommit(checkout: string, commit: string, defaultBranch: string): string {
  for (const ref of ["origin/" + defaultBranch, defaultBranch]) {
    const base = gitText(checkout, ["merge-base", ref, commit]);
    if (base !== "" && base !== commit) return base;
  }
  const parent = gitText(checkout, ["rev-parse", commit + "^"]);
  return parent;
}

function baseJourneyFiles(checkout: string, base: string): string[] {
  if (base === "") return [];
  const listed = gitText(checkout, ["ls-tree", "-r", "--name-only", base]);
  if (listed === "") return [];
  return listed.split("\n").map((file) => file.replaceAll("\\", "/")).filter((rel) =>
    /^(?:apps\/[^/]+\/)?(?:tests|e2e|test)\/.*\.(?:spec|journey)\.(?:ts|tsx|js|mjs)$/.test(rel)
    || /^apps\/[^/]+\/(?:tests|e2e|test)\/.*\.(?:spec|journey)\.(?:ts|tsx|js|mjs)$/.test(rel));
}

type SuiteResult = { file: string; title: string; passed: boolean };

function suiteResults(reportPath: string): SuiteResult[] {
  if (!existsSync(reportPath)) return [];
  const report = JSON.parse(readFileSync(reportPath, "utf8")) as { suites?: unknown[] };
  const out: SuiteResult[] = [];
  const visit = (suite: unknown, fileHint: string): void => {
    if (typeof suite !== "object" || suite === null) return;
    const record = suite as { file?: unknown; suites?: unknown[]; specs?: { title?: unknown; file?: unknown; tests?: { projectName?: string; status?: string; results?: { status?: string }[] }[] }[] };
    const file = typeof record.file === "string" && record.file !== "" ? record.file : fileHint;
    for (const spec of record.specs ?? []) {
      const specFile = typeof spec.file === "string" && spec.file !== "" ? spec.file : file;
      const title = typeof spec.title === "string" ? spec.title : "";
      const tests = spec.tests ?? [];
      const passed = tests.length > 0 && tests.every((test) => {
        const status = test.results?.at(-1)?.status ?? test.status ?? "";
        return status === "passed" || status === "expected";
      });
      out.push({ file: specFile.replaceAll("\\", "/"), title, passed });
    }
    for (const child of record.suites ?? []) visit(child, file);
  };
  for (const suite of report.suites ?? []) visit(suite, "");
  return out;
}


function commandTail(ran: { stdout?: string | null; stderr?: string | null }): string {
  return ((ran.stdout ?? "") + (ran.stderr ?? "")).trim().split("\n").slice(-8).join("\n");
}

function packageUsesNextOrTurbopack(dir: string): boolean {
  for (const name of ["next.config.js", "next.config.mjs", "next.config.ts", "next.config.cjs"]) {
    if (existsSync(join(dir, name))) return true;
  }
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
      scripts?: Record<string, unknown>;
    };
    if (pkg.dependencies?.next !== undefined || pkg.devDependencies?.next !== undefined) return true;
    for (const script of Object.values(pkg.scripts ?? {})) {
      if (typeof script === "string" && (/(^|[\s/])next([\s/]|$)/.test(script) || script.includes("turbopack"))) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function parentRejectsLinkedModules(root: string): boolean {
  if (packageUsesNextOrTurbopack(root)) return true;
  for (const group of ["apps", "packages"]) {
    const dir = join(root, group);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (packageUsesNextOrTurbopack(join(dir, name))) return true;
    }
  }
  return false;
}

function linkParentModules(parentDir: string, checkout: string): void {
  const linkDirs = ["node_modules"];
  const appsDir = join(checkout, "apps");
  if (existsSync(appsDir)) {
    for (const name of readdirSync(appsDir)) linkDirs.push(join("apps", name, "node_modules"));
  }
  const pkgsDir = join(checkout, "packages");
  if (existsSync(pkgsDir)) {
    for (const name of readdirSync(pkgsDir)) linkDirs.push(join("packages", name, "node_modules"));
  }
  for (const rel of linkDirs) {
    const src = join(checkout, rel);
    const dst = join(parentDir, rel);
    if (existsSync(src) && !existsSync(dst)) {
      mkdirSync(dirname(dst), { recursive: true });
      symlinkSync(src, dst, "dir");
    }
  }
}

function installParentDependencies(parentDir: string, checkout: string): string[] | undefined {
  let command = "";
  let args: string[] = [];
  if (existsSync(join(parentDir, "pnpm-lock.yaml"))) {
    command = "pnpm";
    args = ["install", "--frozen-lockfile", "--offline"];
  } else if (existsSync(join(parentDir, "package-lock.json"))) {
    command = "npm";
    args = ["ci", "--offline"];
  } else if (existsSync(join(parentDir, "yarn.lock"))) {
    command = "yarn";
    const version = spawnSync("yarn", ["--version"], { cwd: parentDir, encoding: "utf8" });
    const major = Number(String(version.stdout ?? "1").trim().split(".")[0]);
    args = Number.isFinite(major) && major >= 2 ? ["install", "--immutable"] : ["install", "--frozen-lockfile", "--offline"];
  }
  if (command !== "") {
    const ran = spawnSync(command, args, {
      cwd: parentDir,
      encoding: "utf8",
      timeout: 300_000,
      env: command === "yarn" && args.includes("--immutable") ? { ...process.env, YARN_ENABLE_NETWORK: "0" } : process.env,
    });
    if (ran.status === 0) return undefined;
    const tail = commandTail(ran);
    return ["Fix: the parent commit dependencies could not be installed, so fail-to-pass cannot be scored.", tail === "" ? command + " " + args.join(" ") + " exited (" + String(ran.status) + ")" : tail];
  }
  if (parentRejectsLinkedModules(parentDir)) {
    return ["Fix: the parent commit has no lockfile, and a linked node_modules cannot be used for this project, so fail-to-pass cannot be scored."];
  }
  linkParentModules(parentDir, checkout);
  return undefined;
}

async function parentCommitPassedCriteria(input: {
  checkout: string;
  commit: string;
  defaultBranch: string;
  journeys: readonly { criterion: string; journey: { file: string; title: string } | undefined }[];
}): Promise<string[]> {
  const base = proofBaseCommit(input.checkout, input.commit, input.defaultBranch);
  if (base === "" || base === input.commit) return [];
  const tempRoot = mkdtempSync(join(tmpdir(), "trio-proof-parent-"));
  const parentDir = join(tempRoot, "work");
  const added = spawnSync("git", ["-C", input.checkout, "worktree", "add", "--detach", parentDir, base], { encoding: "utf8" });
  if (added.status !== 0) {
    rmSync(tempRoot, { recursive: true, force: true });
    return ["Fix: the parent commit could not be checked out, so fail-to-pass cannot be scored."];
  }
  let parentWebChild: ChildProcess | undefined;
  let parentApiChild: ChildProcess | undefined;
  try {
    const installed = installParentDependencies(parentDir, input.checkout);
    if (installed !== undefined) return installed;
    const copiedFiles = new Set<string>();
    for (const item of input.journeys) {
      if (item.journey === undefined) continue;
      const rel = item.journey.file;
      if (copiedFiles.has(rel)) continue;
      copiedFiles.add(rel);
      const src = join(input.checkout, rel);
      const dst = join(parentDir, rel);
      if (existsSync(src)) {
        mkdirSync(dirname(dst), { recursive: true });
        copyFileSync(src, dst);
      }
    }
    let parentWebRoot = appRoot(parentDir);
    if (parentWebRoot === parentDir) parentWebRoot = siblingApp(parentDir, "-web", undefined) ?? parentWebRoot;
    if (parentWebRoot === undefined) return [];
    const parentApiRoot = parentWebRoot !== parentDir ? siblingApp(parentDir, "-api", parentWebRoot) : undefined;
    const parentWebBuild = buildProblem(parentWebRoot, "parent website");
    if (parentWebBuild !== undefined) return ["Fix: the parent commit could not be built, so fail-to-pass cannot be scored.", parentWebBuild];
    if (parentApiRoot !== undefined && packageRoot(parentApiRoot) !== packageRoot(parentWebRoot)) {
      const parentApiBuild = buildProblem(parentApiRoot, "parent data service");
      if (parentApiBuild !== undefined) return ["Fix: the parent commit could not be built, so fail-to-pass cannot be scored.", parentApiBuild];
    }
    const pWebPort = await freePort();
    const pApiPort = parentApiRoot === undefined ? undefined : await freePort();
    const pApiBase = pApiPort === undefined ? "" : "http://127.0.0.1:" + String(pApiPort);
    parentApiChild = parentApiRoot === undefined || pApiPort === undefined ? undefined : startApp(parentApiRoot, pApiPort, {});
    parentWebChild = startApp(parentWebRoot, pWebPort, pApiBase === "" ? {} : { API_BASE_URL: pApiBase, API_URL: pApiBase, NEXT_PUBLIC_API_URL: pApiBase });
    const pBase = "http://127.0.0.1:" + String(pWebPort);
    if (parentApiChild !== undefined && pApiPort !== undefined) {
      await waitFor(pApiBase + "/health", 45_000);
    }
    const webReady = await waitFor(pBase + "/", 60_000);
    if (!webReady) return ["Fix: the parent commit could not be started, so fail-to-pass cannot be scored."];
    const byCriterion = new Map<string, boolean[]>();
    for (const [index, item] of input.journeys.entries()) {
      if (item.journey === undefined) continue;
      const runDir = join(tempRoot, "run-" + String(index + 1));
      mkdirSync(runDir, { recursive: true });
      const linked = linkPlaywright(parentDir);
      const config = writeConfig(runDir, parentDir, pBase);
      const args = [checkoutPlaywrightCli(parentDir, item.journey.file), "test", item.journey.file, "--config", config];
      if (item.journey.title !== "") args.push("--grep", item.journey.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      const ran = spawnSync(process.execPath, args, {
        cwd: parentDir,
        encoding: "utf8",
        timeout: 120_000,
        env: playwrightEnv(),
      });
      const report = join(runDir, "report.json");
      const passed = ran.status === 0 && reportPassed(report, "desktop") && reportPassed(report, "mobile");
      if (linked) rmSync(linked, { recursive: true, force: true });
      const list = byCriterion.get(item.criterion) ?? [];
      list.push(passed);
      byCriterion.set(item.criterion, list);
    }
    const problems: string[] = [];
    for (const [criterion, outcomes] of byCriterion.entries()) {
      if (outcomes.length > 0 && outcomes.every((passed) => passed)) {
        problems.push("Fix: fail-to-pass: acceptance journey already passed on the parent commit: " + criterion);
      }
    }
    return problems;
  } finally {
    stopApp(parentWebChild);
    stopApp(parentApiChild);
    spawnSync("git", ["-C", input.checkout, "worktree", "remove", "--force", parentDir], { encoding: "utf8" });
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

function scoreExistingTests(input: {
  checkout: string;
  commit: string;
  defaultBranch: string;
  baseUrl: string;
  runDir: string;
}): { scoring: ProofScoring["passToPass"]; problems: string[] } {
  const base = proofBaseCommit(input.checkout, input.commit, input.defaultBranch);
  const existing = baseJourneyFiles(input.checkout, base);
  const removed = existing.filter((file) => !existsSync(join(input.checkout, file)));
  const problems: string[] = [];
  for (const file of removed) problems.push("Fix: pass-to-pass: an existing test was removed: " + file);
  const present = existing.filter((file) => existsSync(join(input.checkout, file)));
  const tests: { file: string; title: string; passed: boolean }[] = [];
  if (present.length > 0) {
    mkdirSync(input.runDir, { recursive: true });
    const linked = linkPlaywright(input.checkout);
    const config = writeConfig(input.runDir, input.checkout, input.baseUrl);
    const cli = checkoutPlaywrightCli(input.checkout, present[0] ?? "");
    const ran = spawnSync(process.execPath, [cli, "test", ...present, "--config", config], {
      cwd: input.checkout,
      encoding: "utf8",
      timeout: 300_000,
      env: playwrightEnv(),
    });
    writeFileSync(join(input.runDir, "run.log"), String(ran.status) + "\n" + (ran.stdout ?? "") + (ran.stderr ?? ""));
    const results = suiteResults(join(input.runDir, "report.json"));
    if (linked) rmSync(linked, { recursive: true, force: true });
    if (results.length === 0) {
      problems.push("Fix: pass-to-pass: the existing tests could not be run.");
    }
    for (const result of results) {
      const file = result.file.replaceAll("\\", "/");
      const owned = present.some((item) => file === item || file.endsWith("/" + item) || item.endsWith("/" + file));
      if (!owned && present.length > 0) continue;
      tests.push({ file, title: result.title, passed: result.passed });
      if (!result.passed) problems.push("Fix: pass-to-pass: an existing test did not pass: " + file + ": " + result.title);
    }
  }
  return { scoring: { ok: problems.length === 0, base, tests, removed }, problems };
}

async function captureDeliveryProofInner(input: {
  readonly teamDir: string;
  readonly commit: string;
  readonly criteria: readonly string[];
  readonly acceptance?: AcceptancePlan;
  readonly repos: readonly TargetRepo[];
}): Promise<ProofResult> {
  if (input.commit === "") return { ok: false, detail: "Fix: no commit was recorded, so proof cannot be captured." };
  const checkouts = input.repos
    .map((repo) => ({ repo, dir: checkoutPath(input.teamDir, repo) }))
    .filter((item) => existsSync(item.dir));
  if (checkouts.length === 0) return { ok: false, detail: "Fix: no product checkout exists to run for proof." };

  const commits: Record<string, string> = {};
  for (const checkout of checkouts) commits[checkout.repo.repo] = gitHead(checkout.dir);

  const acceptance = input.acceptance ?? acceptanceFromCriteria(input.criteria);
  const recordedCriteria = checkouts.flatMap<{ id: string; text: string }>((item) => {
    const gitDir = spawnSync("git", ["-C", item.dir, "rev-parse", "--absolute-git-dir"], { encoding: "utf8" });
    if (gitDir.status !== 0) return [];
    try {
      const parsed = JSON.parse(readFileSync(join(gitDir.stdout.trim(), "trio-acceptance.json"), "utf8")) as { ids?: unknown; criteria?: unknown };
      const ids = Array.isArray(parsed.ids) ? parsed.ids.filter((id): id is string => typeof id === "string" && /^AC\d+$/.test(id)) : [];
      const typed = Array.isArray(parsed.criteria) ? parsed.criteria as ({ id?: unknown; outcome?: unknown } | null)[] : [];
      return ids.map((id) => {
        const outcome = typed.find((entry) => entry?.id === id)?.outcome;
        return { id, text: typeof outcome === "string" ? outcome : acceptance.userFacing.find((entry) => entry.id === id)?.text ?? id };
      });
    } catch {
      return [];
    }
  });
  const required = recordedCriteria.length > 0 ? [...new Map(recordedCriteria.map((item) => [item.id, item])).values()] : acceptance.userFacing;
  const criteria = required.map((item) => item.id);
  const excluded = excludedReport(acceptance);
  if (criteria.length === 0) {
    const detail = "Fix: the proof names no user-facing acceptance criterion.";
    return { ok: false, detail: excluded === "" ? detail : detail + String.fromCharCode(10) + excluded };
  }
  const browserRequired = checkouts.some((item) => {
    const gitDir = spawnSync("git", ["-C", item.dir, "rev-parse", "--absolute-git-dir"], { encoding: "utf8" });
    return recordedBrowserApps(item.dir, gitDir.status === 0 ? gitDir.stdout.trim() : undefined).length > 0;
  });
  if (!browserRequired) {
    const browserExcluded = required.map((item) => ({ criterion: item.id, text: item.text, reason: NO_BROWSER_APP_REASON }));
    const dir = proofDirectory(input.teamDir, input.commit);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const manifest: ProofManifest = { commit: input.commit, commits, criteria: [], recording: "", shots: [], files: {}, excluded: browserExcluded };
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + String.fromCharCode(10));
    const detail = browserExcluded.map((item) => "Excluded from journey proof: " + item.criterion + " " + item.text + ". Reason: " + item.reason).join(String.fromCharCode(10));
    return { ok: true, detail: [detail, excluded].filter((part) => part !== "").join(String.fromCharCode(10)), manifest };
  }
  const web = checkouts.find((item) => item.repo.role === "frontend" || item.repo.name === "web") ?? checkouts[0];
  const api = checkouts.find((item) => item !== web && (item.repo.role === "backend" || item.repo.name === "api"));
  let webRoot = web === undefined ? undefined : appRoot(web.dir);
  if (web !== undefined && webRoot === web.dir) {
    webRoot = siblingApp(web.dir, "-web", undefined) ?? webRoot;
  }
  if (web === undefined || webRoot === undefined) return { ok: false, detail: "Fix: the website checkout has no start script to run for proof." };
  let apiRoot = api === undefined ? undefined : appRoot(api.dir);
  if (api === undefined && webRoot !== web.dir) apiRoot = siblingApp(web.dir, "-api", webRoot);
  const apiCheckout = api ?? (apiRoot === undefined ? undefined : web);

  const linkedForMatching: string[] = [];
  let journeys: { criterion: string; journey: ReturnType<typeof findJourneyById> }[];
  try {
    for (const item of [web, ...(api === undefined ? [] : [api])]) {
      const linked = linkPlaywright(item.dir);
      if (linked !== undefined) linkedForMatching.push(linked);
    }
    journeys = criteria.flatMap<{ criterion: string; journey: ReturnType<typeof findJourneyById> }>((id) => {
      const listed = listPlaywrightJourneys(web.dir).filter((journey) => journey.tags.some((tag) => tag.replace(/^@/, "") === id));
      const fromApi = listed.length > 0 || api === undefined ? [] : listPlaywrightJourneys(api.dir).filter((journey) => journey.tags.some((tag) => tag.replace(/^@/, "") === id));
      const matches = listed.length > 0 ? listed : fromApi;
      if (matches.length === 0) return [{ criterion: id, journey: undefined }];
      return matches.map((journey) => ({ criterion: id, journey: { file: journey.file, title: journey.title } }));
    });
  } catch (error) {
    return { ok: false, detail: "Fix: proof capture failed. " + (error instanceof Error ? error.message : "unknown error") };
  } finally {
    for (const linked of linkedForMatching) rmSync(linked, { recursive: true, force: true });
  }
  const missing = journeys.filter((item) => item.journey === undefined).map((item) => "Fix: acceptance criterion has no journey: " + item.criterion);
  if (missing.length > 0) {
    const detail = missing.join("\n");
    return { ok: false, detail: excluded === "" ? detail : detail + "\n" + excluded };
  }

  ensureDependencies(webRoot);
  if (apiRoot !== undefined) ensureDependencies(apiRoot);
  const webBuild = buildProblem(webRoot, "website");
  if (webBuild !== undefined) return { ok: false, detail: webBuild };
  if (apiRoot !== undefined && packageRoot(apiRoot) !== packageRoot(webRoot)) {
    const apiBuild = buildProblem(apiRoot, "data service");
    if (apiBuild !== undefined) return { ok: false, detail: apiBuild };
  }

  const webPort = await freePort();
  const apiPort = apiRoot === undefined ? undefined : await freePort();
  const apiChild = apiRoot === undefined || apiPort === undefined ? undefined : startApp(apiRoot, apiPort, {});
  const apiBase = apiPort === undefined ? "" : "http://127.0.0.1:" + String(apiPort);
  const webChild = startApp(webRoot, webPort, apiBase === "" ? {} : { API_BASE_URL: apiBase, API_URL: apiBase, NEXT_PUBLIC_API_URL: apiBase });
  const base = "http://127.0.0.1:" + String(webPort);
  const dir = proofDirectory(input.teamDir, input.commit);
  mkdirSync(dir, { recursive: true });
  try {
    if (apiChild !== undefined && apiPort !== undefined && apiCheckout !== undefined) {
      await waitFor(apiBase + "/health", 60_000);
      const doctor = doctorProblems({
        label: "data service",
        child: apiChild,
        port: apiPort,
        checkout: apiCheckout.dir,
        commit: commits[apiCheckout.repo.repo] ?? "",
        url: apiBase + "/health",
        status: await statusOf(apiBase + "/health"),
      });
      if (doctor.length > 0) return { ok: false, detail: doctor.join("\n") };
    }
    await waitFor(base + "/", 90_000);
    const doctor = doctorProblems({
      label: "website",
      child: webChild,
      port: webPort,
      checkout: web.dir,
      commit: commits[web.repo.repo] ?? "",
      url: base + "/",
      status: await statusOf(base + "/"),
    });
    if (doctor.length > 0) return { ok: false, detail: doctor.join("\n") };

    const shots: ProofShot[] = [];
    const files: Record<string, string> = {};
    let recording = "";
    for (const [index, item] of journeys.entries()) {
      const journey = item.journey;
      if (journey === undefined) continue;
      const runDir = join(dir, "run-" + String(index + 1));
      mkdirSync(runDir, { recursive: true });
      const journeyCheckout = existsSync(join(web.dir, journey.file)) ? web.dir : (api?.dir ?? web.dir);
      const linked = linkPlaywright(journeyCheckout);
      const config = writeConfig(runDir, journeyCheckout, base);
      const args = [checkoutPlaywrightCli(journeyCheckout, journey.file), "test", journey.file, "--config", config];
      if (journey.title !== "") args.push("--grep", journey.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      const ran = spawnSync(process.execPath, args, {
        cwd: journeyCheckout,
        encoding: "utf8",
        timeout: 180_000,
        env: playwrightEnv(),
      });
      writeFileSync(join(runDir, "run.log"), String(ran.status) + "\n" + (ran.stdout ?? "") + (ran.stderr ?? ""));
      const report = join(runDir, "report.json");
      const desktopPassed = ran.status === 0 && reportPassed(report, "desktop");
      const mobilePassed = ran.status === 0 && reportPassed(report, "mobile");
      const pngs = collectFiles(join(runDir, "results"), ".png");
      const videos = collectFiles(join(runDir, "results"), ".webm");
      const traces = collectFiles(join(runDir, "results"), ".zip");
      const desktopSource = pngs.find((file) => file.includes("desktop")) ?? pngs[0];
      const mobileSource = pngs.find((file) => file.includes("mobile")) ?? pngs[1];
      const traceSource = traces[0];
      const desktop = "ac" + String(index + 1) + "-desktop.png";
      const mobile = "ac" + String(index + 1) + "-390.png";
      const trace = "ac" + String(index + 1) + "-trace.zip";
      if (desktopSource !== undefined) copyFileSync(desktopSource, join(dir, desktop));
      if (mobileSource !== undefined) copyFileSync(mobileSource, join(dir, mobile));
      if (traceSource !== undefined) copyFileSync(traceSource, join(dir, trace));
      if (recording === "" && videos[0] !== undefined) {
        copyFileSync(videos[0], join(dir, "journey.webm"));
        recording = "journey.webm";
      }
      if (linked) rmSync(linked, { recursive: true, force: true });
      shots.push({
        criterion: item.criterion,
        journey: journey.file,
        passed: desktopPassed && mobilePassed,
        desktop,
        mobile,
        trace,
      });
    }
    if (recording !== "") files[recording] = sha256(join(dir, recording));
    for (const shot of shots) {
      for (const name of [shot.desktop, shot.mobile, shot.trace]) {
        if (existsSync(join(dir, name))) files[name] = sha256(join(dir, name));
      }
    }
    const existing = scoreExistingTests({
      checkout: web.dir,
      commit: input.commit,
      defaultBranch: web.repo.defaultBranch,
      baseUrl: base,
      runDir: join(dir, "existing-tests"),
    });
    const parentProblems = refactorOnlyMarked(input.teamDir, input.repos, input.commit)
      ? []
      : await parentCommitPassedCriteria({
          checkout: web.dir,
          commit: input.commit,
          defaultBranch: web.repo.defaultBranch,
          journeys,
        });
    const failToPass = {
      ok: shots.length > 0 && shots.every((shot) => shot.passed) && parentProblems.length === 0,
      journeys: shots.map((shot) => ({ criterion: shot.criterion, journey: shot.journey, passed: shot.passed })),
    };
    const scoring: ProofScoring = { failToPass, passToPass: existing.scoring };
    const manifest: ProofManifest = { commit: input.commit, commits, criteria, recording: recording || "journey.webm", shots, files, scoring };
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
    const problems = proofProblems({
      teamDir: input.teamDir,
      commit: input.commit,
      criteria,
      checkouts: checkouts.map((item) => ({ repo: item.repo.repo, dir: item.dir })),
    });
    const scored = [...problems, ...parentProblems, ...existing.problems];
    if (!failToPass.ok && !scored.some((problem) => problem.includes("did not pass"))) {
      scored.push("Fix: fail-to-pass: an acceptance journey did not pass.");
    }
    return scored.length === 0
      ? { ok: true, detail: "Proof captured from the running app for commit " + input.commit.slice(0, 12) + ".", manifest }
      : { ok: false, detail: scored.join("\n"), manifest };
  } catch (error) {
    return { ok: false, detail: "Fix: proof capture failed. " + (error instanceof Error ? error.message : "unknown error") };
  } finally {
    stopApp(webChild);
    stopApp(apiChild);
  }
}

export function proofFiles(teamDir: string, commit: string): string[] {
  const dir = proofDirectory(teamDir, commit);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.endsWith(".png") || name.endsWith(".webm") || name.endsWith(".zip")).sort();
}

export type ProofRecord = {
  readonly commit: string;
  readonly criteria: readonly string[];
  readonly acceptance?: AcceptancePlan;
};

function recordPath(teamDir: string, taskId: string): string {
  return join(teamDir, "proof", "task-" + taskId + ".json");
}

export function writeProofRecord(teamDir: string, taskId: string, record: ProofRecord): void {
  mkdirSync(join(teamDir, "proof"), { recursive: true });
  writeFileSync(recordPath(teamDir, taskId), JSON.stringify(record) + "\n");
}

export function readProofRecord(teamDir: string, taskId: string): ProofRecord | undefined {
  const file = recordPath(teamDir, taskId);
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as ProofRecord;
    if (typeof parsed.commit !== "string") return undefined;
    return { commit: parsed.commit, criteria: Array.isArray(parsed.criteria) ? parsed.criteria : [], ...(parsed.acceptance === undefined ? {} : { acceptance: parsed.acceptance }) };
  } catch {
    return undefined;
  }
}


export async function captureDeliveryProof(input: Parameters<typeof captureDeliveryProofInner>[0]): Promise<ProofResult> {
  return withRefactorWaiver(input.teamDir, input.repos, input.commit, await captureDeliveryProofInner(input));
}

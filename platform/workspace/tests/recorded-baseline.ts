import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { prepareMonorepoBaseline } from "../src/scaffold-prepare.ts";
import { linkBrowserCheckers } from "./fixture-browser-checkers.ts";

const here = dirname(fileURLToPath(import.meta.url));
const bundle = join(here, "fixtures/demo-monorepo.bundle");

if (!process.env.PLAYWRIGHT_PORT) process.env.PLAYWRIGHT_PORT = String(20000 + (process.pid % 20000));

export const recordedCommits = {
  scaffold: "f44f177f016b2a99e581f11d833581cedfa93951",
  prepared5: "8f14ba2a6b7ed29880db61dc9ad44a8eb687259a",
  prepared6: "791277f54b833ff160dcd2eb9f3b211dedf23925",
  prepared7: "67198c9c5e06661849ef083f87edb07336953163",
  prepared8: "8c914bb5f394a715e82e7fd36e139a92df167ba2",
  prepared10: "094cc77b9d14a48864c3bb4f06fb809795c377b0",
} as const;

export const recordedReport = join(here, "fixtures/recorded-html/index.html");
export const recordedPlaywrightReport = join(here, "fixtures/recorded-html/playwright-report.html");
export const recordedGateOutput = join(here, "fixtures/recorded-html/gate-output.txt");
export const recordedOwnership = join(here, "fixtures/recorded-html/path-ownership.json");

function run(cwd: string, command: string, args: string[]): void {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", timeout: 300000, env: { ...process.env, COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" } });
  if (result.status !== 0) throw new Error([command, ...args, String(result.stdout ?? ""), String(result.stderr ?? "")].join("\n"));
}

function cacheRoot(): string {
  const root = join(process.env.TMPDIR || tmpdir(), "trio-recorded-demo");
  mkdirSync(root, { recursive: true });
  const repo = join(root, "repo");
  const lock = join(root, "repo.lock");
  if (!existsSync(join(repo, ".git"))) {
    try {
      mkdirSync(lock);
      if (!existsSync(join(repo, ".git"))) run(root, "git", ["clone", "-q", bundle, "repo"]);
      rmSync(lock, { recursive: true, force: true });
    } catch (error) {
      const started = Date.now();
      while (!existsSync(join(repo, ".git")) && Date.now() - started < 120000) spawnSync("sleep", ["0.2"]);
      if (!existsSync(join(repo, ".git"))) throw error;
    }
  }
  return root;
}

export function recordedRepo(): string {
  cacheRoot();
  return join(process.env.TMPDIR || tmpdir(), "trio-recorded-demo", "repo");
}

function nodeModuleDirs(root: string, prefix = ""): string[] {
  const found: string[] = [];
  const dir = prefix === "" ? root : join(root, prefix);
  if (!existsSync(dir)) return found;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const rel = prefix === "" ? entry.name : prefix + "/" + entry.name;
    if (entry.name === "node_modules" && (entry.isDirectory() || entry.isSymbolicLink())) found.push(rel);
    else if (entry.isDirectory()) found.push(...nodeModuleDirs(root, rel));
  }
  return found;
}

function installedTree(commit: string): string {
  const root = cacheRoot();
  const tree = join(root, "trees", commit);
  if (existsSync(join(tree, "node_modules"))) return tree;
  mkdirSync(dirname(tree), { recursive: true });
  if (existsSync(tree)) rmSync(tree, { recursive: true, force: true });
  run(root, "git", ["clone", "-q", recordedRepo(), tree]);
  run(tree, "git", ["checkout", "-q", commit]);
  run(tree, "corepack", ["pnpm", "install", "--frozen-lockfile"]);
  return tree;
}

export function tagRecordedJourneySpecs(root: string): void {
  const file = join(root, "apps/truecontact-web/tests/home.spec.ts");
  if (!existsSync(file)) return;
  const text = readFileSync(file, "utf8");
  const tagged = text.replace(/\btest\((['"])(.*?)\1,\s*(async)/g, (match, quote: string, title: string, asyncWord: string) => {
    if (match.includes("tag:")) return match;
    return "test(" + quote + title + quote + ", { tag: \"@AC1\" }, " + asyncWord;
  });
  if (tagged !== text) writeFileSync(file, tagged);
}

export function copyRecordedModules(source: string, dest: string): void {
  for (const rel of nodeModuleDirs(source)) {
    const target = join(dest, rel);
    if (existsSync(target)) continue;
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(source, rel), target, { recursive: true, verbatimSymlinks: true });
  }
}

export function installRecordedCheckers(dir: string): void {
  linkBrowserCheckers(dir);
  const apps = join(dir, "apps");
  if (!existsSync(apps)) return;
  for (const name of readdirSync(apps)) linkBrowserCheckers(join(apps, name));
}

export function prepareRecordedBaseline(dir: string): void {
  prepareMonorepoBaseline(dir);
  tagRecordedJourneySpecs(dir);
  for (const args of [["install", "--lockfile-only", "--prefer-offline"], ["install", "--frozen-lockfile", "--prefer-offline"]]) {
    run(dir, "pnpm", args);
  }
  installRecordedCheckers(dir);
  run(dir, "git", ["add", "-A"]);
  run(dir, "git", ["-c", "user.name=trio-test", "-c", "user.email=trio-test@localhost", "commit", "-q", "--allow-empty", "-m", "Prepare recorded baseline"]);
}

export function recordedCheckout(commit: string, install = false): string {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "trio-recorded-"));
  run(dir, "git", ["clone", "-q", recordedRepo(), "."]);
  run(dir, "git", ["checkout", "-q", commit]);
  run(dir, "git", ["checkout", "-q", "-B", "main"]);
  if (install) {
    copyRecordedModules(installedTree(commit), dir);
    installRecordedCheckers(dir);
  }
  return dir;
}

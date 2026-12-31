import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { checkoutPath } from "./config.ts";
import { freePort } from "./product-gate.ts";
import type { TargetRepo } from "./schema.ts";

export type ProofShot = {
  readonly criterion: string;
  readonly path: string;
  readonly desktop: string;
  readonly mobile: string;
};

export type ProofManifest = {
  readonly commit: string;
  readonly commits: Readonly<Record<string, string>>;
  readonly criteria: readonly string[];
  readonly recording: string;
  readonly shots: readonly ProofShot[];
  readonly files: Readonly<Record<string, string>>;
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
  if (!existsSync(file) || statSync(file).size < 100) return false;
  const head = readFileSync(file).subarray(0, 8);
  return head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47;
}

function isWebm(file: string): boolean {
  if (!existsSync(file) || statSync(file).size < 100) return false;
  const head = readFileSync(file).subarray(0, 4);
  return head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;
}

function appRoot(checkout: string): string | undefined {
  if (!existsSync(checkout)) return undefined;
  const candidates = [checkout, join(checkout, "apps/web"), join(checkout, "apps/api")];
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
  const root = existsSync(join(dir, "../../package.json")) && dir.includes("/apps/") ? join(dir, "../..") : dir;
  if (existsSync(join(root, "node_modules"))) return;
  spawnSync("npm", ["install", "--no-audit", "--no-fund"], { cwd: root, encoding: "utf8", timeout: 300_000 });
}

function criterionPath(criterion: string, links: readonly string[]): string {
  const explicit = /(?:^|\s)(\/[a-z0-9][a-z0-9/_-]*)/i.exec(criterion);
  if (explicit?.[1] !== undefined) return explicit[1];
  const words = criterion.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 3);
  let best = "/";
  let score = 0;
  for (const link of links) {
    const hay = link.toLowerCase();
    const hits = words.filter((word) => hay.includes(word)).length;
    if (hits > score) {
      score = hits;
      best = link;
    }
  }
  return best;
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
    if (recorded !== undefined && head !== "" && recorded !== head) {
      problems.push("Fix: the proof for " + checkout.repo + " is not from the commit now in the checkout.");
    }
  }
  const recording = join(dir, manifest.recording || "journey.webm");
  if (!isWebm(recording)) problems.push("Fix: the journey recording for commit " + input.commit.slice(0, 12) + " is missing.");
  else if (manifest.files?.[manifest.recording] !== undefined && manifest.files[manifest.recording] !== sha256(recording)) {
    problems.push("Fix: the journey recording does not match the proof manifest.");
  }
  const criteria = input.criteria.length > 0 ? input.criteria : manifest.criteria;
  if (criteria.length === 0) problems.push("Fix: the proof names no acceptance criterion.");
  for (const criterion of criteria) {
    const shot = manifest.shots?.find((item) => item.criterion === criterion);
    if (shot === undefined) {
      problems.push("Fix: acceptance criterion has no desktop and 390px screenshots: " + criterion);
      continue;
    }
    const desktop = join(dir, shot.desktop);
    const mobile = join(dir, shot.mobile);
    if (!isPng(desktop)) problems.push("Fix: desktop screenshot is missing for: " + criterion);
    if (!isPng(mobile)) problems.push("Fix: 390px screenshot is missing for: " + criterion);
    for (const name of [shot.desktop, shot.mobile]) {
      const file = join(dir, name);
      const expected = manifest.files?.[name];
      if (expected !== undefined && existsSync(file) && expected !== sha256(file)) {
        problems.push("Fix: proof file " + name + " does not match the proof manifest.");
      }
    }
  }
  return problems;
}

export async function captureDeliveryProof(input: {
  readonly teamDir: string;
  readonly commit: string;
  readonly criteria: readonly string[];
  readonly repos: readonly TargetRepo[];
}): Promise<ProofResult> {
  if (input.commit === "") return { ok: false, detail: "Fix: no commit was recorded, so proof cannot be captured." };
  const checkouts = input.repos
    .map((repo) => ({ repo, dir: checkoutPath(input.teamDir, repo) }))
    .filter((item) => existsSync(item.dir));
  if (checkouts.length === 0) return { ok: false, detail: "Fix: no product checkout exists to run for proof." };

  const web = checkouts.find((item) => item.repo.role === "frontend" || item.repo.name === "web") ?? checkouts[0];
  const api = checkouts.find((item) => item !== web && (item.repo.role === "backend" || item.repo.name === "api"));
  const webRoot = web === undefined ? undefined : appRoot(web.dir);
  if (webRoot === undefined) return { ok: false, detail: "Fix: the website checkout has no start script to run for proof." };
  const apiRoot = api === undefined ? undefined : appRoot(api.dir);

  ensureDependencies(webRoot);
  if (apiRoot !== undefined) ensureDependencies(apiRoot);

  const webPort = await freePort();
  const apiPort = apiRoot === undefined ? undefined : await freePort();
  const apiChild = apiRoot === undefined || apiPort === undefined ? undefined : startApp(apiRoot, apiPort, {});
  const apiBase = apiPort === undefined ? "" : "http://127.0.0.1:" + String(apiPort);
  const webChild = startApp(webRoot, webPort, apiBase === "" ? {} : { API_BASE_URL: apiBase, API_URL: apiBase, NEXT_PUBLIC_API_URL: apiBase });
  const base = "http://127.0.0.1:" + String(webPort);
  const dir = proofDirectory(input.teamDir, input.commit);
  mkdirSync(dir, { recursive: true });
  try {
    if (apiChild !== undefined && !(await waitFor(apiBase + "/health", 60_000))) {
      return { ok: false, detail: "Fix: the data service from this commit did not start for proof." };
    }
    if (!(await waitFor(base + "/", 90_000))) {
      return { ok: false, detail: "Fix: the website from this commit did not start for proof." };
    }
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    const videoDir = join(dir, "video");
    mkdirSync(videoDir, { recursive: true });
    try {
      const context = await browser.newContext({ viewport: DESKTOP, recordVideo: { dir: videoDir, size: DESKTOP } });
      const page = await context.newPage();
      await page.goto(base + "/", { waitUntil: "networkidle", timeout: 30_000 });
      const links = await page.$$eval("a[href]", (anchors) =>
        anchors
          .map((anchor) => anchor.getAttribute("href") ?? "")
          .filter((href) => href.startsWith("/") && !href.startsWith("//")),
      );
      const criteria = input.criteria.length > 0 ? [...input.criteria] : ["The delivered change is visible in the running app."];
      const shots: ProofShot[] = [];
      for (const [index, criterion] of criteria.entries()) {
        const path = criterionPath(criterion, links);
        await page.setViewportSize(DESKTOP);
        await page.goto(base + path, { waitUntil: "networkidle", timeout: 30_000 });
        const desktop = "ac" + String(index + 1) + "-desktop.png";
        await page.screenshot({ path: join(dir, desktop), fullPage: true });
        await page.setViewportSize(MOBILE);
        await page.goto(base + path, { waitUntil: "networkidle", timeout: 30_000 });
        const mobile = "ac" + String(index + 1) + "-390.png";
        await page.screenshot({ path: join(dir, mobile), fullPage: true });
        shots.push({ criterion, path, desktop, mobile });
      }
      const video = page.video();
      await context.close();
      const recorded = video === null ? "" : await video.path();
      if (recorded === "" || !existsSync(recorded)) return { ok: false, detail: "Fix: the journey recording was not written." };
      renameSync(recorded, join(dir, "journey.webm"));
      const commits: Record<string, string> = {};
      for (const checkout of checkouts) commits[checkout.repo.repo] = gitHead(checkout.dir);
      const files: Record<string, string> = { "journey.webm": sha256(join(dir, "journey.webm")) };
      for (const shot of shots) {
        files[shot.desktop] = sha256(join(dir, shot.desktop));
        files[shot.mobile] = sha256(join(dir, shot.mobile));
      }
      const manifest: ProofManifest = {
        commit: input.commit,
        commits,
        criteria,
        recording: "journey.webm",
        shots,
        files,
      };
      writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
      const problems = proofProblems({
        teamDir: input.teamDir,
        commit: input.commit,
        criteria,
        checkouts: checkouts.map((item) => ({ repo: item.repo.repo, dir: item.dir })),
      });
      return problems.length === 0
        ? { ok: true, detail: "Proof captured from the running app for commit " + input.commit.slice(0, 12) + ".", manifest }
        : { ok: false, detail: problems.join("\n"), manifest };
    } finally {
      await browser.close();
    }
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
  return readdirSync(dir).filter((name) => name.endsWith(".png") || name.endsWith(".webm")).sort();
}

export type ProofRecord = {
  readonly commit: string;
  readonly criteria: readonly string[];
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
    return { commit: parsed.commit, criteria: Array.isArray(parsed.criteria) ? parsed.criteria : [] };
  } catch {
    return undefined;
  }
}

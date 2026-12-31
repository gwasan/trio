import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const LOCK_PATH = ".opencode/pstack.lock.json";
export const SKILLS_PATH = ".opencode/skills";
export const SYNC_WORKFLOW = ".github/workflows/pstack-sync.yml";
export const SYNC_CRON = "17 16 1 * *";
export const UPSTREAM_REPO = "cursor/plugins";
export const STALE_DAYS = 35;
const LICENSE_TARGET = ".opencode/skills/pstack-license/LICENSE";

export type FileMode = "100644" | "100755";
export type VendoredFile = { readonly data: Buffer; readonly mode: FileMode };
export type Snapshot = Map<string, VendoredFile>;
export type LockEntry = { readonly path: string; readonly source: string; readonly sha256: string; readonly mode: FileMode };
export type PstackLock = {
  readonly repository: string;
  readonly path: string;
  readonly branch: string;
  readonly commit: string;
  readonly skills: readonly string[];
  readonly files: readonly LockEntry[];
};

function safePath(path: string): boolean {
  return path.length > 0 && !path.startsWith("/") && !path.includes("\\") &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

export function allowedSyncPath(path: string): boolean {
  return path === LOCK_PATH || (path.startsWith(SKILLS_PATH + "/") && safePath(path));
}

export function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function sourceFor(path: string, skills: readonly string[]): string | undefined {
  if (path === LICENSE_TARGET) return "pstack/LICENSE";
  for (const skill of skills) {
    if (path.startsWith(SKILLS_PATH + "/" + skill + "/")) {
      return "pstack/skills/" + path.slice(SKILLS_PATH.length + 1);
    }
  }
  return undefined;
}

export function readLock(root: string): PstackLock {
  const file = join(root, LOCK_PATH);
  if (!existsSync(file) || !lstatSync(file).isFile()) throw new Error("Fix: " + LOCK_PATH + " is missing.");
  const value = JSON.parse(readFileSync(file, "utf8")) as Partial<PstackLock> | null;
  if (
    value === null || typeof value !== "object" ||
    value.repository !== UPSTREAM_REPO || value.path !== "pstack" || value.branch !== "main" ||
    typeof value.commit !== "string" || !/^[0-9a-f]{40}$/.test(value.commit) ||
    !Array.isArray(value.skills) || value.skills.length === 0 ||
    !value.skills.every((skill) => typeof skill === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill) && skill !== "pstack-license") ||
    !Array.isArray(value.files) || value.files.length === 0
  ) {
    throw new Error("Fix: " + LOCK_PATH + " must record the upstream repository, path, branch, pinned commit, skills and files.");
  }
  const seen = new Set<string>();
  for (const entry of value.files) {
    if (
      typeof entry !== "object" || entry === null || typeof entry.path !== "string" ||
      !entry.path.startsWith(SKILLS_PATH + "/") || !safePath(entry.path) || seen.has(entry.path) ||
      typeof entry.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(entry.sha256) ||
      (entry.mode !== "100644" && entry.mode !== "100755") ||
      entry.source !== sourceFor(entry.path, value.skills) || entry.source === undefined
    ) {
      throw new Error("Fix: " + LOCK_PATH + " has an invalid file entry.");
    }
    seen.add(entry.path);
  }
  for (const required of [LICENSE_TARGET, ...value.skills.map((skill) => SKILLS_PATH + "/" + skill + "/SKILL.md")]) {
    if (!seen.has(required)) throw new Error("Fix: " + LOCK_PATH + " does not list " + required + ".");
  }
  return value as PstackLock;
}

export function vendoredProblems(root: string): string[] {
  let lock: PstackLock;
  try {
    lock = readLock(root);
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
  const problems: string[] = [];
  const expected = new Map(lock.files.map((entry) => [entry.path, entry]));
  const found = new Set<string>();
  const walk = (rel: string): void => {
    const full = join(root, rel);
    const stat = lstatSync(full);
    if (stat.isDirectory()) {
      for (const name of readdirSync(full).sort()) walk(rel + "/" + name);
      return;
    }
    found.add(rel);
    const entry = expected.get(rel);
    if (entry === undefined) {
      problems.push("Fix: " + rel + " is not recorded in " + LOCK_PATH + ". Keep Trio-specific additions outside " + SKILLS_PATH + "/.");
      return;
    }
    if (!stat.isFile()) {
      problems.push("Fix: " + rel + " must be a regular upstream file.");
      return;
    }
    const mode = (stat.mode & 0o111) !== 0 ? "100755" : "100644";
    if (sha256(readFileSync(full)) !== entry.sha256 || mode !== entry.mode) {
      problems.push("Fix: " + rel + " differs from upstream at " + lock.commit + ". Restore the unmodified upstream file.");
    }
  };
  for (const dir of [".opencode", SKILLS_PATH]) {
    const full = join(root, dir);
    if (!existsSync(full) || !lstatSync(full).isDirectory()) {
      return ["Fix: " + dir + " must be a directory."];
    }
  }
  walk(SKILLS_PATH);
  for (const path of expected.keys()) {
    if (!found.has(path)) problems.push("Fix: " + path + " is missing. Restore the unmodified upstream file.");
  }
  return problems;
}

export function makeLock(commit: string, skills: readonly string[], files: Snapshot): PstackLock {
  return {
    repository: UPSTREAM_REPO,
    path: "pstack",
    branch: "main",
    commit,
    skills: [...skills],
    files: [...files.keys()].sort().map((path) => {
      const file = files.get(path);
      const source = sourceFor(path, skills);
      if (file === undefined || source === undefined) throw new Error("Unexpected vendored path: " + path);
      return { path, source, sha256: sha256(file.data), mode: file.mode };
    }),
  };
}

export function writeSnapshot(root: string, commit: string, skills: readonly string[], files: Snapshot): void {
  const lock = makeLock(commit, skills, files);
  rmSync(join(root, SKILLS_PATH), { recursive: true, force: true });
  for (const [path, file] of files) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.data);
    chmodSync(target, file.mode === "100755" ? 0o755 : 0o644);
  }
  mkdirSync(dirname(join(root, LOCK_PATH)), { recursive: true });
  writeFileSync(join(root, LOCK_PATH), JSON.stringify(lock, null, 2) + "\n");
}

export function sameFiles(lock: PstackLock, files: Snapshot): boolean {
  const next = makeLock(lock.commit, lock.skills, files);
  const sorted = [...lock.files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return JSON.stringify(sorted) === JSON.stringify(next.files);
}

export class Upstream {
  private readonly dir: string;

  constructor(url = "https://github.com/" + UPSTREAM_REPO + ".git") {
    this.dir = mkdtempSync(join(tmpdir(), "trio-pstack-"));
    this.run(["init", "--quiet"]);
    this.run(["remote", "add", "origin", url]);
  }

  private run(args: readonly string[]): Buffer {
    return execFileSync("git", ["-C", this.dir, ...args], {
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
  }

  private text(args: readonly string[]): string {
    return this.run(args).toString("utf8").trim();
  }

  fetch(commit?: string): string {
    if (commit !== undefined && !/^[0-9a-f]{40}$/.test(commit)) throw new Error("Invalid upstream commit.");
    this.run(["fetch", "--quiet", "--no-tags", "origin", commit ?? "+refs/heads/main:refs/remotes/origin/main"]);
    return this.text(["rev-parse", "FETCH_HEAD^{commit}"]);
  }

  private paths(skills: readonly string[]): string[] {
    return ["pstack/LICENSE", ...skills.map((skill) => "pstack/skills/" + skill)];
  }

  snapshot(commit: string, skills: readonly string[]): Snapshot {
    const listing = this.run(["ls-tree", "-r", "-z", commit, "--", ...this.paths(skills)]).toString("utf8");
    const files: Snapshot = new Map();
    for (const item of listing.split("\0")) {
      if (item === "") continue;
      const tab = item.indexOf("\t");
      const [mode, type, object] = item.slice(0, tab).split(" ");
      const source = item.slice(tab + 1);
      if (type !== "blob" || object === undefined || (mode !== "100644" && mode !== "100755")) {
        throw new Error("Upstream contains an unsupported file: " + source);
      }
      const target = source === "pstack/LICENSE" ? LICENSE_TARGET : SKILLS_PATH + "/" + source.slice("pstack/skills/".length);
      if (!safePath(target) || sourceFor(target, skills) !== source) throw new Error("Unsafe upstream path: " + source);
      files.set(target, { data: this.run(["cat-file", "blob", object]), mode });
    }
    for (const required of [LICENSE_TARGET, ...skills.map((skill) => SKILLS_PATH + "/" + skill + "/SKILL.md")]) {
      if (!files.has(required)) throw new Error("Upstream " + commit + " does not contain the source for " + required + ".");
    }
    return files;
  }

  firstChange(pinned: string, latest: string, skills: readonly string[]): { commit: string; date: string } | undefined {
    this.run(["merge-base", "--is-ancestor", pinned, latest]);
    const rows = this.text(["log", "--reverse", "--format=%H %cI", pinned + ".." + latest, "--", ...this.paths(skills)]);
    const [commit, date] = (rows.split("\n")[0] ?? "").split(" ");
    if (!commit || !date) return undefined;
    return { commit, date };
  }

  diff(pinned: string, latest: string, skills: readonly string[]): string {
    return this.run(["diff", "--no-ext-diff", pinned, latest, "--", ...this.paths(skills)]).toString("utf8");
  }

  close(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

export function isStale(firstChangeDate: string | undefined, now: number, openSyncPr: boolean): boolean {
  if (firstChangeDate === undefined || openSyncPr) return false;
  const time = Date.parse(firstChangeDate);
  if (Number.isNaN(time)) throw new Error("Invalid upstream change date.");
  return now - time > STALE_DAYS * 24 * 60 * 60 * 1000;
}

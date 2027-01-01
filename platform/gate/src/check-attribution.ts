import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";

export type AgentIdentity = {
  readonly name: string;
  readonly email: string;
};

function git(root: string, args: readonly string[]): { ok: boolean; out: string } {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  return { ok: result.status === 0, out: String(result.stdout ?? "").trim() };
}

export function loadAgentIdentities(configRoot: string): AgentIdentity[] {
  const file = join(configRoot, "config", "cloud-agent-identities.json");
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { identities?: unknown };
  if (!Array.isArray(parsed.identities)) return [];
  const identities: AgentIdentity[] = [];
  for (const item of parsed.identities) {
    if (item === null || typeof item !== "object") continue;
    const row = item as { name?: unknown; email?: unknown };
    if (typeof row.name !== "string" || typeof row.email !== "string") continue;
    const name = row.name.trim();
    const email = row.email.trim().toLowerCase();
    if (name === "" || email === "") continue;
    identities.push({ name, email });
  }
  return identities;
}

function identityMatches(identities: readonly AgentIdentity[], name: string, email: string): boolean {
  const normalizedEmail = email.trim().toLowerCase();
  const normalizedName = name.trim();
  return identities.some((identity) => identity.email === normalizedEmail && identity.name === normalizedName);
}

function trailerMatches(identities: readonly AgentIdentity[], body: string): boolean {
  for (const line of body.split(/\r?\n/)) {
    const match = line.match(/^Co-authored-by:\s*(.+?)\s*<([^>]+)>\s*$/i);
    if (match === null) continue;
    if (identityMatches(identities, match[1] ?? "", match[2] ?? "")) return true;
  }
  return false;
}

function exemptPath(path: string): boolean {
  const normalized = path.replaceAll("\\", "/");
  if (normalized === "docs" || normalized.startsWith("docs/")) return true;
  if (normalized === "fixtures" || normalized.startsWith("fixtures/") || normalized.includes("/fixtures/")) return true;
  return false;
}

export function resolveCommit(root: string, rev: string): string | undefined {
  const resolved = git(root, ["rev-parse", "--verify", rev + "^{commit}"]);
  return resolved.ok && resolved.out !== "" ? resolved.out : undefined;
}

export function commitFiles(root: string, sha: string): string[] {
  const listed = git(root, ["diff-tree", "--no-commit-id", "--name-only", "-r", "-m", "--root", sha]);
  if (!listed.ok || listed.out === "") return [];
  return [...new Set(listed.out.split("\n").map((line) => line.trim()).filter((line) => line !== ""))];
}

export function commitTouchesCode(root: string, sha: string): boolean {
  const files = commitFiles(root, sha);
  if (files.length === 0) return true;
  return files.some((file) => !exemptPath(file));
}

function overrideAllows(root: string, sha: string): boolean {
  const dir = join(root, "docs", "decisions");
  if (!existsSync(dir)) return false;
  const override = new RegExp("^Attribution override: " + sha + "[ \\t]+\\S", "m");
  for (const name of readdirSync(dir)) {
    if (!/^\d{4}-.+\.md$/.test(name)) continue;
    const text = readFileSync(join(dir, name), "utf8");
    if (!/^## Date\s*\n\s*\d{4}-\d{2}-\d{2}\s*$/m.test(text)) continue;
    if (override.test(text)) return true;
  }
  return false;
}

export function attributionProblems(root: string, revs: readonly string[], configRoot = root): string[] {
  const identities = loadAgentIdentities(configRoot);
  if (identities.length === 0) return ["Fix: config/cloud-agent-identities.json lists no cloud-agent identities."];
  const problems: string[] = [];
  for (const rev of revs) {
    const sha = resolveCommit(root, rev);
    if (sha === undefined) {
      problems.push("Fix: commit " + rev + " was not found.");
      continue;
    }
    if (!commitTouchesCode(root, sha)) continue;
    if (overrideAllows(root, sha)) continue;
    const author = git(root, ["show", "-s", "--format=%an%n%ae%n%B", sha]);
    if (!author.ok) {
      problems.push("Fix: commit " + sha + " could not be read.");
      continue;
    }
    const lines = author.out.split("\n");
    const name = lines[0] ?? "";
    const email = lines[1] ?? "";
    const body = lines.slice(2).join("\n");
    if (identityMatches(identities, name, email) || trailerMatches(identities, body)) continue;
    problems.push(
      "Fix: commit " + sha + " lacks cloud-agent attribution (author " + name + " <" + email + ">).",
    );
  }
  return problems;
}

export function commitsInRange(root: string, range: string): string[] {
  const listed = git(root, ["rev-list", "--reverse", range]);
  if (!listed.ok) throw new Error("Fix: commit range " + range + " could not be read.");
  return listed.out.split("\n").map((line) => line.trim()).filter((line) => line !== "");
}

function defaultRange(root: string): string | undefined {
  const head = resolveCommit(root, "HEAD");
  if (head === undefined) return undefined;
  for (const baseRef of ["origin/main", "main"]) {
    const base = resolveCommit(root, baseRef);
    if (base !== undefined) return base + ".." + head;
  }
  return undefined;
}

function checkRoot(): string {
  const cwd = process.cwd();
  const inside = git(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.ok && inside.out === "true") return cwd;
  return repoRoot(import.meta.url);
}

function parseArgs(argv: readonly string[]): { commits: string[]; range?: string } {
  const commits: string[] = [];
  let range: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--commit") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error("Fix: --commit needs a revision.");
      commits.push(value);
      index += 1;
      continue;
    }
    if (arg === "--range") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error("Fix: --range needs A..B.");
      range = value;
      index += 1;
      continue;
    }
    throw new Error("Fix: use --commit SHA or --range A..B.");
  }
  return range === undefined ? { commits } : { commits, range };
}

if (isDirectRun(import.meta.url)) {
  try {
    const root = checkRoot();
    const configRoot = existsSync(join(root, "config", "cloud-agent-identities.json"))
      ? root
      : repoRoot(import.meta.url);
    const parsed = parseArgs(process.argv.slice(2));
    const commits = [...parsed.commits];
    let range = parsed.range;
    if (commits.length === 0 && range === undefined) {
      const base = (process.env.TRIO_ATTRIBUTION_BASE ?? process.env.BASE_SHA ?? "").trim();
      const head = (process.env.TRIO_ATTRIBUTION_HEAD ?? process.env.HEAD_SHA ?? process.env.GITHUB_SHA ?? "").trim();
      if (base !== "") range = base + ".." + (head === "" ? "HEAD" : head);
      else if (head !== "") commits.push(head);
      else range = defaultRange(root);
    }
    if (range !== undefined) commits.push(...commitsInRange(root, range));
    if (commits.length === 0 && range === undefined) {
      console.error("Fix: pass --commit SHA, --range A..B, or set BASE_SHA and HEAD_SHA.");
      process.exit(1);
    }
    const problems = attributionProblems(root, commits, configRoot);
    if (problems.length > 0) {
      for (const problem of problems) console.error(problem);
      process.exit(1);
    }
    console.log(commits.length === 0 ? "attribution: ok (no commits in range)" : "attribution: ok");
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Fix: the attribution check failed.");
    process.exit(1);
  }
}

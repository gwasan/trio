import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";

export interface SharedPathRule {
  readonly path: string;
  readonly owner: string;
}

export interface TeamPathOwner {
  readonly team: string;
  readonly paths: readonly string[];
}

export interface PathOwnershipConfig {
  readonly team: string;
  readonly repo: string;
  readonly ownedPaths: readonly string[];
  readonly teamOwners: readonly TeamPathOwner[];
  readonly sharedPaths: readonly SharedPathRule[];
}

export interface PathOverlap {
  readonly repo: string;
  readonly leftTeam: string;
  readonly rightTeam: string;
  readonly leftPattern: string;
  readonly rightPattern: string;
}

function normalizePath(input: string): string {
  return input.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function globToRegExp(pattern: string): RegExp {
  const normPattern = normalizePath(pattern).replace(/\/+$/, "");
  const escaped = normPattern
    .replace(/[.+^$()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "__GLOBSTAR_SLASH__")
    .replace(/\*\*/g, "__GLOBSTAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replaceAll("__GLOBSTAR_SLASH__", "(?:.+/)?")
    .replaceAll("__GLOBSTAR__", ".*");
  return new RegExp("^" + escaped + "(?:/.*)?$");
}

export function globMatches(pattern: string, filePath: string): boolean {
  return globToRegExp(pattern).test(normalizePath(filePath));
}

function staticPrefix(pattern: string): string {
  const norm = normalizePath(pattern);
  const idx = norm.search(/[*?]/);
  return (idx === -1 ? norm : norm.slice(0, idx)).replace(/\/+$/, "");
}

export function patternsOverlap(left: string, right: string): boolean {
  const l = normalizePath(left).replace(/\/+$/, "");
  const r = normalizePath(right).replace(/\/+$/, "");
  if (l === r) return true;
  if (globMatches(l, r.replace(/\*\*/g, "x").replace(/\*/g, "x"))) return true;
  if (globMatches(r, l.replace(/\*\*/g, "x").replace(/\*/g, "x"))) return true;
  const lp = staticPrefix(l);
  const rp = staticPrefix(r);
  if (!lp || !rp) return true;
  return lp === rp || lp.startsWith(rp + "/") || rp.startsWith(lp + "/");
}

export function detectPathOverlap(
  deliveries: readonly { readonly team: string; readonly repo: string; readonly paths: readonly string[] }[],
): PathOverlap[] {
  const overlaps: PathOverlap[] = [];
  for (let i = 0; i < deliveries.length; i++) {
    const a = deliveries[i]!;
    for (let j = i + 1; j < deliveries.length; j++) {
      const b = deliveries[j]!;
      if (a.team === b.team || a.repo !== b.repo) continue;
      for (const leftPattern of a.paths) {
        for (const rightPattern of b.paths) {
          if (patternsOverlap(leftPattern, rightPattern)) {
            overlaps.push({
              repo: a.repo,
              leftTeam: a.team,
              rightTeam: b.team,
              leftPattern,
              rightPattern,
            });
          }
        }
      }
    }
  }
  return overlaps;
}

export function overlapProblems(
  deliveries: readonly { readonly team: string; readonly repo: string; readonly paths: readonly string[] }[],
): string[] {
  return detectPathOverlap(deliveries).map(
    (item) =>
      "Fix: overlapping path ownership in " +
      item.repo +
      " between " +
      item.leftTeam +
      " (" +
      item.leftPattern +
      ") and " +
      item.rightTeam +
      " (" +
      item.rightPattern +
      "). Narrow ownedPaths or serialize work before starting.",
  );
}

export function pathOwnershipPrompt(ownership: PathOwnershipConfig): string {
  if (ownership.ownedPaths.length === 0 && ownership.sharedPaths.length === 0) return "";
  const peerTeams = (ownership.teamOwners ?? []).filter((entry) => entry.team !== ownership.team);
  const lines = [
    "Path ownership for team " + ownership.team + " in " + ownership.repo + ":",
    "- Owned paths (writable): " + (ownership.ownedPaths.length > 0 ? ownership.ownedPaths.join(", ") : "(none)"),
  ];
  if (peerTeams.length > 0) {
    lines.push("- Other teams' paths (read-only context; submit a cross-team request to the owning team instead of editing directly):");
    for (const peer of peerTeams) {
      lines.push("  - Team " + peer.team + " owns " + peer.paths.join(", "));
    }
  }
  for (const shared of ownership.sharedPaths) {
    if (shared.owner === ownership.team) {
      lines.push("- Shared path " + shared.path + " is owned by your team (" + shared.owner + ").");
    } else {
      lines.push("- Shared path " + shared.path + " is read-only for " + ownership.team + " (owned by " + shared.owner + "). Submit a cross-team request to " + shared.owner + " for contract changes.");
    }
  }
  return lines.join("\n");
}

export function preparePathOwnership(root: string, ownership: PathOwnershipConfig | null): void {
  const target = join(root, ".trio", "path-ownership.json");
  if (!ownership || (ownership.ownedPaths.length === 0 && ownership.sharedPaths.length === 0)) return;
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(ownership, null, 2) + "\n");
}

function isIgnoredOwnershipFile(filePath: string): boolean {
  const norm = normalizePath(filePath);
  return norm.startsWith(".trio/") || norm === ".gitignore";
}

function readChangedFilesForOwnership(root: string): string[] {
  const out = new Set<string>();
  const runGit = (args: string[]): string[] => {
    const r = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    if (r.status !== 0) return [];
    return (r.stdout || "").split("\n").map((line) => line.trim()).filter(Boolean);
  };
  for (const file of runGit(["diff", "--name-only", "HEAD"])) out.add(file);
  for (const file of runGit(["diff", "--cached", "--name-only"])) out.add(file);
  for (const file of runGit(["ls-files", "--others", "--exclude-standard"])) out.add(file);
  if (out.size === 0) {
    for (const file of runGit(["diff", "--name-only", "origin/main...HEAD"])) out.add(file);
  }
  return [...out].map(normalizePath).filter((file) => !isIgnoredOwnershipFile(file));
}

export function pathOwnershipProblems(root: string, changedFiles?: readonly string[]): string[] {
  const file = join(root, ".trio", "path-ownership.json");
  if (!existsSync(file)) return [];
  let config: PathOwnershipConfig;
  try {
    config = JSON.parse(readFileSync(file, "utf8")) as PathOwnershipConfig;
  } catch {
    return [];
  }
  if (!config || !Array.isArray(config.ownedPaths) || config.ownedPaths.length === 0) return [];
  const files = (changedFiles ? [...changedFiles] : readChangedFilesForOwnership(root))
    .map(normalizePath)
    .filter((f) => !isIgnoredOwnershipFile(f));
  const peerTeams = (config.teamOwners ?? []).filter((entry) => entry.team !== config.team);
  const problems: string[] = [];
  for (const changed of files) {
    const shared = (config.sharedPaths ?? []).find((rule) => globMatches(rule.path, changed));
    if (shared && shared.owner !== config.team) {
      problems.push(
        "Fix: " +
          changed +
          " is a shared path owned by team " +
          shared.owner +
          ", not " +
          config.team +
          ". Submit a cross-team request to " +
          shared.owner +
          " instead of editing it directly.",
      );
      continue;
    }
    const owned = config.ownedPaths.some((pattern) => globMatches(pattern, changed));
    if (owned) continue;
    const peer = peerTeams.find((entry) => (entry.paths ?? []).some((p) => globMatches(p, changed)));
    if (peer) {
      problems.push(
        "Fix: " +
          changed +
          " is outside team " +
          config.team +
          "'s owned paths (owned by " +
          peer.team +
          "). Submit a cross-team request to " +
          peer.team +
          " instead of editing it directly.",
      );
    } else {
      problems.push(
        "Fix: " +
          changed +
          " is outside team " +
          config.team +
          "'s owned paths (" +
          config.ownedPaths.join(", ") +
          "). Submit a cross-team request to the owning team or platform team instead of editing it directly.",
      );
    }
  }
  return problems;
}

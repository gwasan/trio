import { frontendContextTestPaths } from "./journey-locations.ts";
import { loadProductPolicyFile, type QualityTools } from "./policy.ts";
import { resolveStackAdapter } from "./adapters/index.ts";
import { productGateScript, workflowText } from "./product-gate.ts";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, join, relative } from "node:path";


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
  readonly defaultBranch?: string;
  readonly defaultOwner?: string;
}

export interface PathOverlap {
  readonly repo: string;
  readonly leftTeam: string;
  readonly rightTeam: string;
  readonly leftPattern: string;
  readonly rightPattern: string;
}

export const PATH_OWNERSHIP_FILE = ".trio/path-ownership.json";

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
  lines.push("- All other repository paths are read-only context. Do not edit them; submit a cross-team request to the owning team or platform team.");
  for (const shared of ownership.sharedPaths) {
    if (shared.owner === ownership.team) {
      lines.push("- Shared path " + shared.path + " is owned by your team (" + shared.owner + ").");
    } else {
      lines.push("- Shared path " + shared.path + " is read-only for " + ownership.team + " (owned by " + shared.owner + "). Submit a cross-team request to " + shared.owner + " for contract changes.");
    }
  }
  return lines.join("\n");
}

interface CommittedPathOwnership {
  readonly repo: string;
  readonly teams: readonly TeamPathOwner[];
  readonly sharedPaths: readonly SharedPathRule[];
  readonly defaultBranch?: string;
  readonly defaultOwner?: string;
}

function contextTestPaths(paths: readonly string[]): string[] {
  const extra: string[] = [];
  for (const pattern of paths) {
    const parts = normalizePath(pattern).split('/');
    if (parts.length !== 5 || parts[0] !== 'apps' || parts[4] !== '**') continue;
    const app = parts[1]!;
    const context = parts[3]!;
    if (!/^[a-z][a-z0-9-]*$/.test(context)) continue;
    if (parts[2] === 'app') {
      extra.push(...frontendContextTestPaths(app, context));
    } else if (parts[2] === 'src') {
      extra.push('apps/' + app + '/tests/' + context + '/**', 'apps/' + app + '/test/' + context + '/**');
    }
  }
  return extra;
}

function committedOwnershipText(ownership: PathOwnershipConfig): string {
  const teams = new Map<string, string[]>();
  for (const owner of ownership.teamOwners ?? []) {
    const paths = teams.get(owner.team) ?? [];
    for (const pattern of [...owner.paths, ...contextTestPaths(owner.paths)]) if (!paths.includes(pattern)) paths.push(pattern);
    teams.set(owner.team, paths);
  }
  if (ownership.team !== "") {
    const paths = teams.get(ownership.team) ?? [];
    for (const pattern of [...ownership.ownedPaths, ...contextTestPaths(ownership.ownedPaths)]) if (!paths.includes(pattern)) paths.push(pattern);
    teams.set(ownership.team, paths);
  }
  const document = {
    version: 1,
    repo: ownership.repo,
    teams: [...teams.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([team, paths]) => ({ team, paths: [...paths].sort() })),
    sharedPaths: [...ownership.sharedPaths].sort((a, b) => a.path.localeCompare(b.path) || a.owner.localeCompare(b.owner)),
    ...(ownership.defaultBranch === undefined ? {} : { defaultBranch: ownership.defaultBranch }),
    ...(ownership.defaultOwner === undefined || ownership.defaultOwner === "" ? {} : { defaultOwner: ownership.defaultOwner }),
  };
  return JSON.stringify(document, null, 2) + "\n";
}

function gitText(root: string, args: string[]): string | undefined {
  const ran = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (ran.status !== 0) return undefined;
  return String(ran.stdout ?? "");
}

function removeExcludeEntry(root: string): void {
  const exclude = gitText(root, ["rev-parse", "--git-path", "info/exclude"]);
  if (exclude === undefined || exclude.trim() === "") return;
  const raw = exclude.trim();
  const excludePath = raw.startsWith("/") ? raw : join(root, raw);
  if (!existsSync(excludePath)) return;
  const lines = readFileSync(excludePath, "utf8").split("\n");
  if (!lines.includes("/" + PATH_OWNERSHIP_FILE)) return;
  writeFileSync(excludePath, lines.filter((line) => line !== "/" + PATH_OWNERSHIP_FILE).join("\n"));
}

export function preparePathOwnership(root: string, ownership: PathOwnershipConfig | null): void {
  if (!existsSync(root) || !statSync(root).isDirectory()) return;
  removeExcludeEntry(root);
  const target = join(root, PATH_OWNERSHIP_FILE);
  if (!ownership || (ownership.ownedPaths.length === 0 && ownership.sharedPaths.length === 0 && !(ownership.teamOwners ?? []).some((owner) => owner.paths.length > 0) && (ownership.defaultOwner === undefined || ownership.defaultOwner === ""))) {
    return;
  }
  const next = committedOwnershipText(ownership);
  if (existsSync(target) && readFileSync(target, "utf8") === next) return;
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, next);
}

export function pathOwnershipReadOnlyContext(root: string, ownership: PathOwnershipConfig): string {
  const prompt = pathOwnershipPrompt(ownership);
  if (prompt === "") return "";
  const listed = spawnSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" });
  const files = listed.status === 0 ? listed.stdout.split("\0").filter(Boolean) : [];
  const readonly = files.filter((file) => !file.startsWith(".trio/") && (
    ownership.sharedPaths.some((rule) => globMatches(rule.path, file) && rule.owner !== ownership.team) ||
    (!ownership.ownedPaths.some((pattern) => globMatches(pattern, file)) && ownership.teamOwners.some((owner) => owner.team !== ownership.team && owner.paths.some((pattern) => globMatches(pattern, file))))
  ));
  readonly.sort((a, b) => {
    const rank = (file: string): number => ownership.sharedPaths.some((rule) => globMatches(rule.path, file)) ? 0 : 1;
    return rank(a) - rank(b) || a.localeCompare(b);
  });
  const lines = [prompt];
  let budget = 12000;
  for (const file of readonly.slice(0, 30)) {
    const full = join(root, file);
    if (!existsSync(full) || !statSync(full).isFile() || !/\.(ts|tsx|js|jsx|mjs|cjs|json|yaml|yml)$/.test(file)) continue;
    const content = readFileSync(full, "utf8").slice(0, Math.min(3000, budget));
    if (content === "") continue;
    lines.push("Read-only file " + file + ":\n" + content);
    budget -= content.length;
    if (budget <= 0) break;
  }
  return lines.join("\n");
}

export function ownershipOverlapProblems(ownership: PathOwnershipConfig): string[] {
  const sharedOnly = (team: string, pattern: string): boolean =>
    ownership.sharedPaths.some((rule) => rule.path === pattern && rule.owner === team);
  const entries = ownership.teamOwners.map((owner) => ({
    team: owner.team,
    repo: ownership.repo,
    paths: owner.paths.filter((pattern) => !ownership.sharedPaths.some((rule) => rule.path === pattern && rule.owner !== owner.team)),
  })).filter((entry) => entry.team === ownership.team || entry.paths.length > 0);
  const mine = entries.filter((entry) => entry.team === ownership.team);
  const relevant = mine.length > 0 ? [{ team: ownership.team, repo: ownership.repo, paths: mine[0]!.paths }] : [{ team: ownership.team, repo: ownership.repo, paths: ownership.ownedPaths }];
  const problems: string[] = [];
  for (const other of entries) {
    if (other.team === ownership.team) continue;
    for (const overlap of detectPathOverlap([...relevant, other])) {
      if (sharedOnly(overlap.leftTeam, overlap.rightPattern) || sharedOnly(overlap.rightTeam, overlap.leftPattern)) continue;
      problems.push(...overlapProblems([
        { team: overlap.leftTeam, repo: overlap.repo, paths: [overlap.leftPattern] },
        { team: overlap.rightTeam, repo: overlap.repo, paths: [overlap.rightPattern] },
      ]));
    }
  }
  return [...new Set(problems)];
}

function isIgnoredOwnershipFile(filePath: string): boolean {
  const norm = normalizePath(filePath);
  if (norm === PATH_OWNERSHIP_FILE) return false;
  return norm.startsWith(".trio/") || norm.startsWith(".trio-delivery/") || norm === ".gitignore";
}

function ownershipBaseRefs(defaultBranch: string): string[] {
  const named = String(process.env.GITHUB_BASE_REF ?? "").trim();
  return [...(named === "" ? [] : ["origin/" + named, named]), "origin/" + defaultBranch, defaultBranch];
}

function readChangedFilesForOwnership(root: string, defaultBranch = "main"): string[] {
  const out = new Set<string>();
  const runGit = (args: string[]): string[] => {
    const r = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    if (r.status !== 0) return [];
    return (r.stdout || "").split("\0").filter(Boolean);
  };
  for (const file of runGit(["diff", "-z", "--no-renames", "--name-only", "HEAD"])) out.add(file);
  for (const file of runGit(["diff", "-z", "--no-renames", "--cached", "--name-only"])) out.add(file);
  for (const file of runGit(["ls-files", "-z", "--others", "--exclude-standard"])) out.add(file);
  for (const base of ownershipBaseRefs(defaultBranch)) {
    const exists = spawnSync("git", ["merge-base", base, "HEAD"], { cwd: root, encoding: "utf8" });
    if (exists.status !== 0) continue;
    const merge = exists.stdout.trim();
    for (const file of runGit(["diff", "-z", "--no-renames", "--name-only", merge, "HEAD"])) out.add(file);
    break;
  }
  return [...out].map(normalizePath).filter((file) => !isIgnoredOwnershipFile(file));
}

function ownershipCommittedInHistory(root: string, defaultBranch: string): boolean {
  if (gitText(root, ["cat-file", "-e", "HEAD:" + PATH_OWNERSHIP_FILE]) !== undefined) return true;
  for (const base of ownershipBaseRefs(defaultBranch)) {
    if (gitText(root, ["cat-file", "-e", base + ":" + PATH_OWNERSHIP_FILE]) !== undefined) return true;
  }
  const tracked = gitText(root, ["ls-files", "--", PATH_OWNERSHIP_FILE]);
  return tracked !== undefined && tracked.trim() !== "";
}

function teamFromBranchName(name: string): string | undefined {
  const match = /^trio\/([^/]+)\/.+/.exec(name.trim());
  return match === null ? undefined : match[1];
}

function deliveringTeam(root: string, explicit?: string): string | undefined {
  if (explicit !== undefined && explicit.trim() !== "") return explicit.trim();
  const envTeam = String(process.env.TRIO_TEAM ?? "").trim();
  if (envTeam !== "") return envTeam;
  const branch = (gitText(root, ["rev-parse", "--abbrev-ref", "HEAD"]) ?? "").trim();
  const fromBranch = teamFromBranchName(branch);
  if (fromBranch !== undefined) return fromBranch;
  const headRef = teamFromBranchName(String(process.env.GITHUB_HEAD_REF ?? ""));
  if (headRef !== undefined) return headRef;
  const deliveryDir = join(root, ".trio-delivery");
  if (existsSync(deliveryDir)) {
    const teams = new Set<string>();
    for (const entry of readdirSync(deliveryDir)) {
      if (!entry.endsWith(".json")) continue;
      try {
        const record = JSON.parse(readFileSync(join(deliveryDir, entry), "utf8")) as { team?: unknown };
        if (typeof record.team === "string" && record.team !== "") teams.add(record.team);
      } catch {
        continue;
      }
    }
    if (teams.size === 1) return [...teams][0];
  }
  return undefined;
}

function parseCommittedOwnership(text: string): CommittedPathOwnership | undefined {
  const parsed = JSON.parse(text) as Record<string, unknown>;
  if (parsed === null || typeof parsed !== "object") return undefined;
  const sharedPaths = Array.isArray(parsed.sharedPaths)
    ? (parsed.sharedPaths as SharedPathRule[]).filter((rule) => rule && typeof rule.path === "string" && typeof rule.owner === "string")
    : [];
  const defaultBranch = typeof parsed.defaultBranch === "string" ? parsed.defaultBranch : undefined;
  const defaultOwner = typeof parsed.defaultOwner === "string" && parsed.defaultOwner !== "" ? parsed.defaultOwner : undefined;
  const repo = typeof parsed.repo === "string" ? parsed.repo : "";
  if (Array.isArray(parsed.teams)) {
    const teams = (parsed.teams as TeamPathOwner[]).filter((entry) => entry && typeof entry.team === "string" && Array.isArray(entry.paths));
    return { repo, teams, sharedPaths, ...(defaultBranch === undefined ? {} : { defaultBranch }), ...(defaultOwner === undefined ? {} : { defaultOwner }) };
  }
  if (Array.isArray(parsed.teamOwners) || Array.isArray(parsed.ownedPaths)) {
    const teams = new Map<string, string[]>();
    for (const owner of Array.isArray(parsed.teamOwners) ? (parsed.teamOwners as TeamPathOwner[]) : []) {
      if (!owner || typeof owner.team !== "string" || !Array.isArray(owner.paths)) continue;
      teams.set(owner.team, [...owner.paths]);
    }
    if (typeof parsed.team === "string" && Array.isArray(parsed.ownedPaths)) {
      teams.set(parsed.team, [...new Set([...(teams.get(parsed.team) ?? []), ...(parsed.ownedPaths as string[])])]);
    }
    return { repo, teams: [...teams.entries()].map(([team, paths]) => ({ team, paths })), sharedPaths, ...(defaultBranch === undefined ? {} : { defaultBranch }), ...(defaultOwner === undefined ? {} : { defaultOwner }) };
  }
  return undefined;
}

function generatedPackageJson(base: string): string | undefined {
  try {
    const pkg = JSON.parse(base) as { scripts?: Record<string, string> };
    const scripts = { ...(pkg.scripts ?? {}) };
    if (typeof scripts.test !== "string" || scripts.test.trim() === "") scripts.test = "node --test";
    scripts.gate = "node scripts/trio-product-gate.mjs";
    return `${JSON.stringify({ ...pkg, scripts }, null, 2)}\n`;
  } catch {
    return undefined;
  }
}

function generatedWorkflowTexts(root: string): string[] {
  const policyFile = join(root, "trio.config.yaml");
  const policy = loadProductPolicyFile(existsSync(policyFile) ? root : dirname(root));
  const tools = policy.qualityTools;
  const variants: QualityTools[] = [tools, { coverage: false, dependency_audit: false, container_scan: false, load_smoke: false, otel: false }];
  return variants.map((variant) => workflowText(variant));
}

function baseFileText(root: string, defaultBranch: string, file: string): string | undefined {
  for (const base of ownershipBaseRefs(defaultBranch)) {
    const merge = spawnSync("git", ["merge-base", base, "HEAD"], { cwd: root, encoding: "utf8" });
    if (merge.status !== 0) continue;
    const shown = spawnSync("git", ["show", merge.stdout.trim() + ":" + file], { cwd: root, encoding: "utf8" });
    return shown.status === 0 ? shown.stdout : undefined;
  }
  return undefined;
}

function walkDirectoryOwnershipFiles(root: string, dir: string, out: Set<string>): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const full = join(dir, entry.name);
    const rel = normalizePath(relative(root, full));
    if (isIgnoredOwnershipFile(rel)) continue;
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      walkDirectoryOwnershipFiles(root, full, out);
    } else {
      out.add(rel);
    }
  }
}

function expandDirectoryOwnershipPaths(root: string, files: readonly string[]): string[] {
  const expanded = new Set<string>();
  for (const file of files) {
    expanded.add(file);
    const full = join(root, file);
    if (!existsSync(full)) continue;
    const stat = lstatSync(full);
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      walkDirectoryOwnershipFiles(root, full, expanded);
    }
  }
  return [...expanded];
}

function isUnchangedGeneratedFile(root: string, defaultBranch: string, file: string): boolean {
  if (file !== "package.json" && file !== "scripts/trio-product-gate.mjs" && file !== ".github/workflows/trio-product-gate.yml") {
    return false;
  }
  const full = join(root, file);
  if (!existsSync(full) || !lstatSync(full).isFile()) return false;
  const current = readFileSync(full, "utf8");
  if (file === "package.json") {
    const base = baseFileText(root, defaultBranch, file);
    if (base === undefined) return false;
    return generatedPackageJson(base) === current;
  }
  if (file === "scripts/trio-product-gate.mjs") {
    if (typeof productGateScript === "function" && typeof resolveStackAdapter === "function") {
      return productGateScript(resolveStackAdapter(undefined, root).id) === current;
    }
    const stamp = /const TRIO_GATE_SHA256 = "([0-9a-f]+)";/.exec(current);
    if (stamp === null) return false;
    const unstamped = current.replace(stamp[0], () => "const TRIO_GATE_SHA256 = " + '""' + ";");
    return createHash("sha256").update(unstamped).digest("hex") === stamp[1];
  }
  if (file === ".github/workflows/trio-product-gate.yml") return generatedWorkflowTexts(root).includes(current);
  return false;
}

export function pathOwnershipProblems(root: string, changedFiles?: readonly string[], team?: string): string[] {
  const file = join(root, PATH_OWNERSHIP_FILE);
  const missingMessage = "Fix: " + PATH_OWNERSHIP_FILE + " is missing. This repository uses committed path ownership; restore the committed file (trio generate writes it from the team configuration) before delivering.";
  if (!existsSync(file)) {
    return ownershipCommittedInHistory(root, "main") ? [missingMessage] : [];
  }
  let config: CommittedPathOwnership | undefined;
  try {
    config = parseCommittedOwnership(readFileSync(file, "utf8"));
  } catch {
    return ["Fix: " + PATH_OWNERSHIP_FILE + " is not valid JSON. Restore the committed path ownership before delivering."];
  }
  if (config === undefined) return ["Fix: " + PATH_OWNERSHIP_FILE + " has no teams list. Restore the committed path ownership before delivering."];
  const files = expandDirectoryOwnershipPaths(
    root,
    (changedFiles ? [...changedFiles] : readChangedFilesForOwnership(root, config.defaultBranch ?? "main"))
      .map(normalizePath)
      .filter((f) => !isIgnoredOwnershipFile(f)),
  );
  if (files.length === 0) return [];
  const actor = deliveringTeam(root, team);
  if (actor === undefined) {
    return ["Fix: " + PATH_OWNERSHIP_FILE + " declares path ownership, but the delivering team is unknown. Deliver on a trio/<team>/<id> branch or set TRIO_TEAM."];
  }
  const configuredTeams = (process.env.TRIO_TEAMS ?? "").split(",").map((part) => part.trim()).filter((part) => part !== "");
  const staleOwner = (owner: string): boolean => configuredTeams.length > 0 && !configuredTeams.includes(owner);
  const soleConfiguredActor = configuredTeams.length === 1 && configuredTeams[0] === actor;
  const known = config.teams.some((entry) => entry.team === actor) || config.sharedPaths.some((rule) => rule.owner === actor) || config.defaultOwner === actor || configuredTeams.includes(actor);
  if (!known) {
    return ["Fix: team " + actor + " has no entry in " + PATH_OWNERSHIP_FILE + ". Add the team to the committed path ownership before delivering."];
  }
  const ownedPaths = config.teams.find((entry) => entry.team === actor)?.paths ?? [];
  const peerTeams = config.teams.filter((entry) => entry.team !== actor && !staleOwner(entry.team));
  const staleDefault = config.defaultOwner !== undefined && staleOwner(config.defaultOwner);
  const problems: string[] = [];
  for (const changed of files) {
    if (isUnchangedGeneratedFile(root, config.defaultBranch ?? "main", changed)) continue;
    if (changed === PATH_OWNERSHIP_FILE) {
      const presentInBase = ownershipBaseRefs(config.defaultBranch ?? "main").some((base) => gitText(root, ["cat-file", "-e", base + ":" + PATH_OWNERSHIP_FILE]) !== undefined);
      const presentInHead = gitText(root, ["cat-file", "-e", "HEAD:" + PATH_OWNERSHIP_FILE]) !== undefined;
      if (!presentInBase && !presentInHead) continue;
      const owner = config.sharedPaths.find((rule) => globMatches(rule.path, changed))?.owner;
      if (owner !== undefined && owner === actor) continue;
      if (ownedPaths.some((pattern) => globMatches(pattern, changed))) continue;
      if (soleConfiguredActor && (owner === undefined || staleOwner(owner))) continue;
      problems.push("Fix: " + changed + " is the committed path ownership configuration and team " + actor + " does not own it. Submit a cross-team request to change path ownership.");
      continue;
    }
    const shared = config.sharedPaths.find((rule) => globMatches(rule.path, changed) && !staleOwner(rule.owner));
    if (shared && shared.owner !== actor) {
      problems.push(
        "Fix: " +
          changed +
          " is a shared path owned by team " +
          shared.owner +
          ", not " +
          actor +
          ". Submit a cross-team request to " +
          shared.owner +
          " instead of editing it directly.",
      );
      continue;
    }
    if (shared && shared.owner === actor) continue;
    const owned = ownedPaths.some((pattern) => globMatches(pattern, changed));
    if (owned) continue;
    const peer = peerTeams.find((entry) => (entry.paths ?? []).some((p) => globMatches(p, changed)));
    if (peer) {
      problems.push(
        "Fix: " +
          changed +
          " is outside team " +
          actor +
          "'s owned paths (owned by " +
          peer.team +
          "). Submit a cross-team request to " +
          peer.team +
          " instead of editing it directly.",
      );
    } else if (config.defaultOwner !== undefined && config.defaultOwner === actor) {
      continue;
    } else if (soleConfiguredActor && (config.defaultOwner === undefined || staleDefault)) {
      continue;
    } else if (config.defaultOwner !== undefined && !staleDefault) {
      problems.push(
        "Fix: " +
          changed +
          " is not covered by any path ownership pattern and belongs to defaultOwner " +
          config.defaultOwner +
          ", not " +
          actor +
          ". Submit a cross-team request to " +
          config.defaultOwner +
          " instead of editing it directly.",
      );
    } else {
      problems.push(
        "Fix: " +
          changed +
          " is not covered by any path ownership pattern and defaultOwner is not set. Set defaultOwner in trio.config.yaml or add an ownership pattern before editing it.",
      );
    }
  }
  return problems;
}

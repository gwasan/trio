import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";

export type JourneyMatch = {
  readonly file: string;
  readonly title: string;
};

type ListedJourney = {
  readonly file: string;
  readonly title: string;
  readonly titlePath: readonly string[];
  readonly tags: readonly string[];
};

function walkJourneyFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git" || name === ".next") continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walkJourneyFiles(full, out);
    else out.push(full);
  }
}

function journeyFiles(checkout: string): string[] {
  const files: string[] = [];
  walkJourneyFiles(checkout, files);
  return files
    .map((file) => relative(checkout, file).replaceAll("\\", "/"))
    .filter((rel) => /^(?:apps\/[^/]+\/)?(?:tests|e2e|test)\/.*\.(?:spec|journey)\.(?:ts|tsx|js|mjs)$/.test(rel) || /^apps\/[^/]+\/(?:tests|e2e|test)\/.*\.(?:spec|journey)\.(?:ts|tsx|js|mjs)$/.test(rel))
    .sort();
}

function playwrightCli(checkout: string, journeyFile: string): string | undefined {
  let dir = dirname(join(checkout, journeyFile));
  while (true) {
    const candidate = join(dir, "node_modules", "@playwright", "test", "cli.js");
    if (existsSync(candidate)) return candidate;
    if (dir === checkout || dirname(dir) === dir) break;
    dir = dirname(dir);
  }
  const root = join(checkout, "node_modules", "@playwright", "test", "cli.js");
  return existsSync(root) ? root : undefined;
}

function titlePrefixId(segment: string): string | undefined {
  const match = /^\s*(AC\d+)\b/.exec(segment);
  return match === null ? undefined : match[1];
}

function tagHasId(tags: readonly string[], id: string): boolean {
  return tags.some((tag) => tag.replace(/^@/, "") === id);
}

function collectListed(suite: unknown, parents: readonly string[], fileHint: string, out: ListedJourney[]): void {
  if (suite === null || typeof suite !== "object") return;
  const record = suite as { title?: unknown; file?: unknown; specs?: unknown[]; suites?: unknown[] };
  const title = typeof record.title === "string" ? record.title : "";
  const file = typeof record.file === "string" && record.file !== "" ? record.file : fileHint;
  const path = title === "" ? [...parents] : [...parents, title];
  for (const spec of record.specs ?? []) {
    if (spec === null || typeof spec !== "object") continue;
    const item = spec as { title?: unknown; file?: unknown; tags?: unknown };
    const specTitle = typeof item.title === "string" ? item.title : "";
    const specFile = typeof item.file === "string" && item.file !== "" ? item.file : file;
    const tags = Array.isArray(item.tags) ? item.tags.map((tag) => String(tag)) : [];
    out.push({ file: specFile, title: specTitle, titlePath: [...path, specTitle], tags });
  }
  for (const child of record.suites ?? []) collectListed(child, path, file, out);
}

function listJourneys(checkout: string): ListedJourney[] {
  const files = journeyFiles(checkout);
  if (files.length === 0) return [];
  let cli: string | undefined;
  for (const file of files) {
    cli = playwrightCli(checkout, file);
    if (cli !== undefined) break;
  }
  if (cli === undefined) return [];
  const ran = spawnSync(process.execPath, [cli, "test", ...files, "--list", "--reporter=json"], {
    cwd: checkout,
    encoding: "utf8",
    timeout: 120000,
    env: { ...process.env, NODE_PATH: undefined },
    maxBuffer: 32 * 1024 * 1024,
  });
  const text = String(ran.stdout || "");
  const start = text.indexOf("{");
  if (start < 0) return [];
  let report: { suites?: unknown[] };
  try {
    report = JSON.parse(text.slice(start)) as { suites?: unknown[] };
  } catch {
    return [];
  }
  const out: ListedJourney[] = [];
  for (const suite of report.suites ?? []) collectListed(suite, [], "", out);
  return out;
}

export function findJourneyById(checkout: string, id: string): JourneyMatch | undefined {
  for (const journey of listJourneys(checkout)) {
    if (!tagHasId(journey.tags, id)) continue;
    return { file: journey.file.replaceAll("\\", "/"), title: journey.title };
  }
  return undefined;
}

export type ListedPlaywrightJourney = {
  readonly file: string;
  readonly title: string;
  readonly tags: readonly string[];
};

export function listPlaywrightJourneys(checkout: string): ListedPlaywrightJourney[] {
  return listJourneys(checkout).map((journey) => ({
    file: journey.file.replaceAll("\\", "/"),
    title: journey.title,
    tags: journey.tags,
  }));
}

export function unmappedCriterionProblems(checkout: string, ids: readonly string[]): string[] {
  const problems: string[] = [];
  for (const id of ids) {
    if (findJourneyById(checkout, id) === undefined) problems.push("Fix: acceptance criterion has no journey: " + id);
  }
  return problems;
}

export function readRecordedCriterionIds(gitDir: string): string[] {
  const file = join(gitDir, "trio-acceptance.json");
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { ids?: unknown };
    if (!Array.isArray(parsed.ids)) return [];
    return parsed.ids.filter((item): item is string => typeof item === "string" && /^AC\d+$/.test(item));
  } catch {
    return [];
  }
}

export type BrowserScope = {
  readonly ownedPaths?: readonly string[];
  readonly includeOtherApps?: boolean;
};

export const NO_BROWSER_APP_REASON = "no browser app in delivery scope";

export type RecordedAcceptance = {
  readonly ids: readonly string[];
  readonly scope?: BrowserScope;
  readonly browserRequired?: boolean;
};

function scopeCovers(pattern: string, app: string): boolean {
  const normalized = pattern.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\//, "").replace(/\/+$/, "");
  if (normalized === "" || normalized === "." || normalized === "**") return true;
  const escaped = normalized.split("").map((char) => {
    if (char === "*") return ".*";
    if (char === "?") return "[^/]";
    return /[.+^${}()|[\]\\]/.test(char) ? "\\" + char : char;
  }).join("");
  const matcher = new RegExp("^" + escaped + "(?:/.*)?$");
  const prefixes = app === "" ? ["playwright.config.ts", "tests", "e2e", "test"] : [app, app + "/playwright.config.ts", app + "/tests", app + "/e2e", app + "/test"];
  if (prefixes.some((candidate) => matcher.test(candidate))) return true;
  const wildcard = normalized.search(/[*?]/);
  const fixed = (wildcard < 0 ? normalized : normalized.slice(0, wildcard)).replace(/\/+$/, "");
  if (fixed === "") return true;
  if (app === "") return fixed === "tests" || fixed === "e2e" || fixed === "test" || fixed.startsWith("tests/") || fixed.startsWith("e2e/") || fixed.startsWith("playwright.config.");
  return fixed === app || fixed.startsWith(app + "/") || app.startsWith(fixed + "/");
}

export function browserAppsInScope(checkout: string, scope?: BrowserScope): string[] {
  if (!existsSync(checkout)) return [];
  const dirs = [""];
  const apps = join(checkout, "apps");
  if (existsSync(apps) && statSync(apps).isDirectory()) {
    for (const name of readdirSync(apps).sort()) {
      if (statSync(join(apps, name)).isDirectory()) dirs.push("apps/" + name);
    }
  }
  const result: string[] = [];
  for (const dir of dirs) {
    const full = join(checkout, dir);
    const configs = readdirSync(full).filter((name) => /^playwright\.config\.(?:ts|mts|cts|js|mjs|cjs)$/.test(name) && statSync(join(full, name)).isFile());
    if (configs.length === 0) continue;
    const owned = scope?.ownedPaths ?? [];
    if (owned.length === 0 || scope?.includeOtherApps === true || owned.some((pattern) => scopeCovers(pattern, dir))) result.push(dir === "" ? "." : dir);
  }
  return result;
}

export function readRecordedAcceptance(gitDir: string): RecordedAcceptance {
  const file = join(gitDir, "trio-acceptance.json");
  if (!existsSync(file)) return { ids: [] };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as RecordedAcceptance;
    const ids = Array.isArray(parsed.ids) ? parsed.ids.filter((item): item is string => typeof item === "string" && /^AC\d+$/.test(item)) : [];
    return {
      ids,
      ...(parsed.scope === undefined ? {} : { scope: parsed.scope }),
      ...(parsed.browserRequired === true ? { browserRequired: true } : {}),
    };
  } catch {
    return { ids: [] };
  }
}

export function recordedBrowserApps(checkout: string, gitDir: string | undefined): string[] {
  const recorded: RecordedAcceptance = gitDir === undefined ? { ids: [] } : readRecordedAcceptance(gitDir);
  const current = browserAppsInScope(checkout, recorded.scope);
  if (current.length > 0) return current;
  return recorded.browserRequired === true ? ["."] : [];
}

export function journeyMockProblems(checkout: string): string[] {
  const problems: string[] = [];
  for (const file of journeyFiles(checkout)) {
    const full = join(checkout, file);
    if (!existsSync(full)) continue;
    const text = readFileSync(full, "utf8");
    if (/\.route(?:FromHAR|WebSocket)?\s*\(/.test(text)) {
      problems.push("Fix: proof journey mocks network routes (use the real backend): " + file);
    }
  }
  return problems;
}

export function recordedMappingProblems(checkout: string, gitDir: string): string[] {
  return [...acceptanceCoverageProblems(checkout, gitDir), ...journeyTagProblems(checkout, gitDir), ...journeyMockProblems(checkout)];
}

export function acceptanceCoverageProblems(checkout: string, gitDir: string): string[] {
  const recorded = readRecordedAcceptance(gitDir);
  if (recorded.ids.length === 0) {
    return existsSync(join(gitDir, "trio-acceptance.json"))
      ? ["Fix: the recorded acceptance criteria file is unreadable or names no criterion, so journeys cannot be checked."]
      : [];
  }
  if (recordedBrowserApps(checkout, gitDir).length === 0) return [];
  return unmappedCriterionProblems(checkout, recorded.ids);
}


function deliveryChangedPaths(checkout: string): Set<string> | undefined {
  const git = (args: string[]) => spawnSync("git", ["-C", checkout, ...args], { encoding: "utf8" });
  const head = git(["rev-parse", "--verify", "HEAD"]);
  if (head.status !== 0) return undefined;
  const changed = new Set<string>();
  const add = (args: string[]) => {
    const ran = git(args);
    if (ran.status !== 0) return;
    for (const name of ran.stdout.split("\n")) if (name.trim() !== "") changed.add(name.trim().replaceAll("\\", "/"));
  };
  add(["diff", "--name-only", "HEAD"]);
  add(["diff", "--name-only", "--cached"]);
  add(["ls-files", "--others", "--exclude-standard"]);
  let base = "";
  for (const ref of ["origin/main", "main"]) {
    const merge = git(["merge-base", ref, "HEAD"]);
    if (merge.status === 0 && merge.stdout.trim() !== "" && merge.stdout.trim() !== head.stdout.trim()) {
      base = merge.stdout.trim();
      break;
    }
  }
  if (base === "") {
    const parent = git(["rev-parse", "--verify", "HEAD~1"]);
    if (parent.status === 0) base = parent.stdout.trim();
  }
  if (base !== "") add(["diff", "--name-only", base + "..HEAD"]);
  return changed;
}

export function journeyTagProblems(checkout: string, gitDir: string): string[] {
  const recorded = readRecordedAcceptance(gitDir);
  const apps = recordedBrowserApps(checkout, gitDir);
  if (recorded.ids.length === 0 || apps.length === 0) return [];
  const files = journeyFiles(checkout);
  const listed = listJourneys(checkout);
  if (files.length > 0 && listed.length === 0) {
    return ["Fix: Playwright could not list the journey tests to check their acceptance criterion tags."];
  }
  const configApps = browserAppsInScope(checkout);
  const problems: string[] = [];
  const changedPaths = deliveryChangedPaths(checkout);
  for (const journey of listed) {
    const file = journey.file.replaceAll("\\", "/");
    if (changedPaths !== undefined && !changedPaths.has(file)) continue;
    const app = /^apps\/[^/]+(?=\/)/.exec(file)?.[0] ?? ".";
    if (configApps.length > 0 && !configApps.includes(app) && !configApps.includes(".")) continue;
    if (!apps.includes(app) && !apps.includes(".")) continue;
    if (journey.tags.some((tag) => recorded.ids.includes(tag.replace(/^@/, "")))) continue;
    const prefix = journey.titlePath.map((segment) => titlePrefixId(segment)).find((id) => id !== undefined && recorded.ids.includes(id));
    const problem = prefix === undefined
      ? "Fix: Playwright test has no acceptance criterion tag: " + file + ": " + journey.title
      : "Fix: title prefix is not accepted as an acceptance criterion tag: " + file + ": " + journey.title + ". Put @" + prefix + " on the test or an enclosing describe.";
    if (!problems.includes(problem)) problems.push(problem);
  }
  return problems;
}

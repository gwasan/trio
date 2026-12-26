import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";
import { isDeclaredBuildOutput } from "./stack-profile.ts";

const sourceFile = /(?:^|\/)apps\/([a-z0-9-]+)\/(?:api|web)\/src\//;
const testFile = /(?:^|\/)apps\/([a-z0-9-]+)\/(?:api|web)\/tests\/.+\.(?:test|spec)\.ts$/;
const testModules = new Set(["node:test", "@playwright/test"]);

function normalise(file: string): string {
  return file.replaceAll("\\", "/").replace(/^\.\//, "");
}

function unwrap(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

/** Local names that mean `test` or `it` from `node:test` or `@playwright/test`, including a default import, `import { test as check }`, and a const bound to that alias. */
function localTestNames(source: ts.SourceFile): Set<string> {
  const names = new Set<string>(["test", "it"]);
  let grew = true;
  const consider = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      node.importClause !== undefined &&
      !node.importClause.isTypeOnly &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      testModules.has(node.moduleSpecifier.text)
    ) {
      const clause = node.importClause;
      if (clause.name !== undefined && !names.has(clause.name.text)) {
        names.add(clause.name.text);
        grew = true;
      }
      const bindings = clause.namedBindings;
      if (bindings !== undefined && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          if (element.isTypeOnly) continue;
          const imported = (element.propertyName ?? element.name).text;
          if ((imported === "test" || imported === "it") && !names.has(element.name.text)) {
            names.add(element.name.text);
            grew = true;
          }
        }
      }
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      const initializer = unwrap(node.initializer);
      if (ts.isIdentifier(initializer) && names.has(initializer.text) && !names.has(node.name.text)) {
        names.add(node.name.text);
        grew = true;
      }
    }
    ts.forEachChild(node, consider);
  };
  while (grew) {
    grew = false;
    consider(source);
  }
  return names;
}

function isRealTestCallee(expression: ts.Expression, names: ReadonlySet<string>): boolean {
  const node = unwrap(expression);
  if (ts.isIdentifier(node)) return names.has(node.text);
  if (!ts.isPropertyAccessExpression(node)) return false;
  const property = node.name.text;
  if (property === "skip" || property === "todo") return false;
  if (property !== "only") return false;
  const object = unwrap(node.expression);
  return ts.isIdentifier(object) && names.has(object.text);
}

function stripNoise(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "").replace(/\s+/g, "");
}

function assertionRoot(expression: ts.Expression): string | undefined {
  const node = unwrap(expression);
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return assertionRoot(node.expression);
  if (ts.isCallExpression(node)) return assertionRoot(node.expression);
  return undefined;
}

/** Fingerprints of assert(...) and expect(...) calls. Whitespace and comments are ignored. */
export function assertionFingerprints(text: string): string[] {
  const source = ts.createSourceFile("team-test.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const rootName = assertionRoot(node.expression);
      if (rootName === "assert" || rootName === "expect") found.push(stripNoise(node.getText(source)));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** True when `next` has an assert or expect call that `base` does not. */
export function hasNewAssertion(next: string, base: string): boolean {
  const previous = new Set(assertionFingerprints(base));
  return assertionFingerprints(next).some((fingerprint) => !previous.has(fingerprint));
}

/** True when the TypeScript syntax tree contains a test() or it() call. Comments are not calls. */
export function hasRealTestCall(text: string): boolean {
  const source = ts.createSourceFile("team-test.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const names = localTestNames(source);
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(node) && isRealTestCallee(node.expression, names)) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** True when two test files have the same syntax tree once comments are removed. */
export function sameTestContent(before: string, after: string): boolean {
  return printTest(before) === printTest(after);
}

function printTest(text: string): string {
  const source = ts.createSourceFile("team-test.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });
  return printer.printFile(source).trim();
}

export type TeamChangeOptions = {
  /** Paths removed in this change. A deleted test does not count as a changed test. */
  readonly deleted?: readonly string[];
  /** Destinations of a content-preserving rename. A rename alone does not count as a changed test. */
  readonly renameOnly?: readonly string[];
  /** Reads the file at the change. When set, the file must contain a real test call and an assertion. */
  readonly read?: (path: string) => string | undefined;
  /**
   * Reads the same test at the base revision. When set, the file counts only
   * if it adds an assert or expect call the base text does not have.
   * A missing base file is an empty string.
   */
  readonly readBase?: (path: string) => string | undefined;
  /** Previous body of a test file. Comments and whitespace alone do not count as a change. */
  readonly previous?: (path: string) => string | undefined;
};

export function missingTeamTestProblems(files: readonly string[], options: TeamChangeOptions = {}): string[] {
  const deleted = new Set((options.deleted ?? []).map(normalise));
  const renameOnly = new Set((options.renameOnly ?? []).map(normalise));
  const sources = new Map<string, string[]>();
  const deletedTests = new Map<string, string[]>();
  const tested = new Set<string>();
  for (const file of files) {
    const path = normalise(file);
    if (path === "platform/gate/fixtures" || path.startsWith("platform/gate/fixtures/")) continue;
    const source = sourceFile.exec(path);
    const team = source?.[1];
    if (team !== undefined && !deleted.has(path) && !renameOnly.has(path)) {
      const list = sources.get(team) ?? [];
      list.push(path);
      sources.set(team, list);
    }
    const test = testFile.exec(path);
    const testedTeam = test?.[1];
    if (testedTeam === undefined) continue;
    if (deleted.has(path)) {
      const list = deletedTests.get(testedTeam) ?? [];
      list.push(path);
      deletedTests.set(testedTeam, list);
      continue;
    }
    if (renameOnly.has(path)) continue;
    if (options.read !== undefined) {
      const text = options.read(path);
      if (text === undefined || !hasRealTestCall(text)) continue;
      if (options.readBase !== undefined) {
        const base = options.readBase(path) ?? "";
        if (!hasNewAssertion(text, base)) continue;
      }
      const before = options.previous?.(path);
      if (before !== undefined && sameTestContent(before, text)) continue;
    }
    tested.add(testedTeam);
  }
  const problems: string[] = [];
  for (const team of [...sources.keys()].sort()) {
    if (tested.has(team)) continue;
    const paths = sources.get(team) ?? [];
    const removed = deletedTests.get(team) ?? [];
    const requirement =
      "that calls test() or it() and adds an assertion the base version does not have. A deleted file, a rename, a comment or whitespace-only edit, or a file with no new assertion does not count.";
    if (removed.length > 0) {
      problems.push(
        `Fix: ${paths.join(", ")} changes ${team} source and this change deletes ${removed.join(", ")} without adding or changing a test for ${team}. Add or change a file under apps/${team}/api/tests/ or apps/${team}/web/tests/ ${requirement}`,
      );
      continue;
    }
    problems.push(
      `Fix: ${paths.join(", ")} changes ${team} source and this change does not add or change a test for ${team}. Add or change a file under apps/${team}/api/tests/ or apps/${team}/web/tests/ ${requirement}`,
    );
  }
  return problems;
}

export interface ParsedNameStatus {
  files: string[];
  deleted: string[];
  renameOnly: string[];
  renames: { from: string; to: string; score: number }[];
  renamedFrom: Record<string, string>;
  copiedFrom: Record<string, string>;
}

/** Path whose base text a rename or copy should be compared with. */
export function changeBase(changes: ParsedNameStatus, path: string): string {
  return changes.renamedFrom[path] ?? changes.copiedFrom[path] ?? path;
}

export function parseNameStatus(text: string): ParsedNameStatus {
  const files: string[] = [];
  const deleted: string[] = [];
  const renameOnly: string[] = [];
  const renames: ParsedNameStatus["renames"] = [];
  const renamedFrom: Record<string, string> = {};
  const copiedFrom: Record<string, string> = {};
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const parts = line.split("\t");
    const status = parts[0] ?? "";
    if (status.startsWith("R") || status.startsWith("C")) {
      const score = Number(status.slice(1));
      const source = normalise(parts[1] ?? "");
      const destination = normalise(parts[2] ?? "");
      if (destination === "") continue;
      files.push(destination);
      renames.push({ from: source, to: destination, score });
      if (status.startsWith("R") && source !== "") renamedFrom[destination] = source;
      if (status.startsWith("C") && source !== "") copiedFrom[destination] = source;
      if (score === 100) renameOnly.push(destination);
      continue;
    }
    const path = normalise(parts[1] ?? "");
    if (path === "") continue;
    files.push(path);
    if (status.startsWith("D")) deleted.push(path);
  }
  return { files, deleted, renameOnly, renames, renamedFrom, copiedFrom };
}

function workItemId(text: string): string | undefined {
  const visible = text.replace(/```[\s\S]*?```/g, "");
  return /^identifier:\s*["']?([A-Za-z0-9-]+)["']?\s*$/m.exec(visible)?.[1];
}

function isSpecMarkdown(rel: string): boolean {
  const path = rel.replaceAll("\\", "/");
  return /(?:^|\/)specs\//.test(path) && path.toLowerCase().endsWith(".md");
}

function specFiles(dir: string, root: string, files: string[]): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name === "node_modules" || name === ".git" || name === ".pnpm-shared-store") continue;
    const path = join(dir, name);
    const rel = relative(root, path).replaceAll("\\", "/");
    if (isDeclaredBuildOutput(root, rel)) continue;
    if (rel === "platform/gate/fixtures" || rel.startsWith("platform/gate/fixtures/")) continue;
    if (statSync(path).isDirectory()) {
      specFiles(path, root, files);
      continue;
    }
    if (isSpecMarkdown(rel)) files.push(path);
  }
}

export function duplicateSpecProblems(root: string): string[] {
  const byId = new Map<string, string[]>();
  const files: string[] = [];
  specFiles(root, root, files);
  for (const file of files) {
    const id = workItemId(readFileSync(file, "utf8"));
    if (id === undefined) continue;
    const display = relative(root, file).replaceAll("\\", "/");
    const list = byId.get(id) ?? [];
    list.push(display);
    byId.set(id, list);
  }
  const problems: string[] = [];
  for (const [id, files] of [...byId.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    if (files.length < 2) continue;
    problems.push(
      `Fix: work item ${id} has more than one spec: ${files.sort().join(", ")}. Write the spec to specs/<team>/${id}.md and remove the other file.`,
    );
  }
  return problems;
}

function git(root: string, args: readonly string[]): string {
  const result = spawnSync("git", [...args], { cwd: root, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`Fix: git ${args.join(" ")} failed. The evidence check fails closed.\n${result.stderr}`);
  }
  return result.stdout;
}

function changedFiles(root: string, env: NodeJS.ProcessEnv): { text: string; base: string; head: string } {
  const head = env.HEAD_SHA && env.HEAD_SHA !== "" ? env.HEAD_SHA : "HEAD";
  let base = env.BASE_SHA && env.BASE_SHA !== "" ? env.BASE_SHA : "";
  if (base === "") {
    for (const candidate of ["origin/main", "main"]) {
      const found = spawnSync("git", ["rev-parse", "--verify", candidate], { cwd: root, encoding: "utf8" });
      if (found.status === 0) {
        base = candidate;
        break;
      }
    }
  }
  if (base === "") throw new Error("Fix: no main ref. The evidence check fails closed.");
  return {
    text: git(root, ["diff", "--name-status", "--find-renames", "--find-copies-harder", `${base}...${head}`]),
    base,
    head,
  };
}

function fileAt(root: string, rev: string, path: string): string | undefined {
  const result = spawnSync("git", ["show", `${rev}:${path}`], { cwd: root, encoding: "utf8" });
  if (result.status !== 0) return undefined;
  return result.stdout;
}

export function evidenceProblems(root: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const change = changedFiles(root, env);
  const changes = parseNameStatus(change.text);
  const mergeBase = git(root, ["merge-base", change.base, change.head]).trim();
  const earlier = (path: string): string | undefined => fileAt(root, mergeBase, changeBase(changes, path));
  return [
    ...duplicateSpecProblems(root),
    ...missingTeamTestProblems(changes.files, {
      deleted: changes.deleted,
      renameOnly: changes.renameOnly,
      read: (path) => {
        try {
          return readFileSync(join(root, path), "utf8");
        } catch {
          return undefined;
        }
      },
      readBase: earlier,
      previous: earlier,
    }),
  ];
}

if (isDirectRun(import.meta.url)) {
  try {
    const root = process.argv[2] !== undefined && process.argv[2] !== "" ? process.argv[2] : repoRoot(import.meta.url);
    const problems = evidenceProblems(root);
    if (problems.length === 0) {
      console.log("evidence: ok");
    } else {
      for (const problem of problems) console.error(problem);
      process.exit(1);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "evidence check failed";
    console.error(message);
    process.exit(1);
  }
}

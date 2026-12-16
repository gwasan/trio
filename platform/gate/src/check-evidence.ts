import { readdirSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, relative } from "node:path";
import ts from "typescript";

import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";

const sourceFile = /(?:^|\/)(?:apis|screens)\/([a-z0-9-]+)\/src\//;
const testFile = /(?:^|\/)(?:apis|screens)\/([a-z0-9-]+)\/tests\/.+\.(?:test|spec)\.ts$/;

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

function isTestName(name: string, aliases: ReadonlySet<string>): boolean {
  return name === "test" || name === "it" || aliases.has(name);
}

/** Local names that mean `test` or `it` from `node:test`, including `import { test as check }` and a const bound to that alias. */
function testAliases(source: ts.SourceFile): ReadonlySet<string> {
  const names = new Set<string>();
  let grew = true;
  const consider = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      node.importClause !== undefined &&
      !node.importClause.isTypeOnly &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text === "node:test" &&
      node.importClause.namedBindings !== undefined &&
      ts.isNamedImports(node.importClause.namedBindings)
    ) {
      for (const element of node.importClause.namedBindings.elements) {
        if (element.isTypeOnly) continue;
        const imported = (element.propertyName ?? element.name).text;
        if ((imported === "test" || imported === "it") && !names.has(element.name.text)) {
          names.add(element.name.text);
          grew = true;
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

function isRealTestCallee(expression: ts.Expression, aliases: ReadonlySet<string>): boolean {
  const node = unwrap(expression);
  if (ts.isIdentifier(node)) return isTestName(node.text, aliases);
  if (!ts.isPropertyAccessExpression(node)) return false;
  const property = node.name.text;
  if (property === "skip" || property === "todo") return false;
  if (property !== "only") return false;
  const object = unwrap(node.expression);
  return ts.isIdentifier(object) && isTestName(object.text, aliases);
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
  const aliases = testAliases(source);
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(node) && isRealTestCallee(node.expression, aliases)) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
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
      const base = options.readBase === undefined ? "" : (options.readBase(path) ?? "");
      if (text === undefined || !hasRealTestCall(text) || !hasNewAssertion(text, base)) continue;
    }
    tested.add(testedTeam);
  }
  const problems: string[] = [];
  for (const team of [...sources.keys()].sort()) {
    if (tested.has(team)) continue;
    const paths = sources.get(team) ?? [];
    const removed = deletedTests.get(team) ?? [];
    if (removed.length > 0) {
      problems.push(
        `Fix: ${paths.join(", ")} changes ${team} source and this change deletes ${removed.join(", ")} without adding or changing a test for ${team}. Add or change a file under apis/${team}/tests/ or screens/${team}/tests/ that calls test() or it() and adds an assertion the base version does not have. A deleted file, a rename, or a file with no new assertion does not count.`,
      );
      continue;
    }
    problems.push(
      `Fix: ${paths.join(", ")} changes ${team} source and this change does not add or change a test for ${team}. Add or change a file under apis/${team}/tests/ or screens/${team}/tests/ that calls test() or it() and adds an assertion the base version does not have. A deleted file, a rename, or a file with no new assertion does not count.`,
    );
  }
  return problems;
}

export interface ParsedNameStatus {
  files: string[];
  deleted: string[];
  renameOnly: string[];
  renames: { from: string; to: string; score: number }[];
}

export function parseNameStatus(text: string): ParsedNameStatus {
  const files: string[] = [];
  const deleted: string[] = [];
  const renameOnly: string[] = [];
  const renames: ParsedNameStatus["renames"] = [];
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
      if (score === 100) renameOnly.push(destination);
      continue;
    }
    const path = normalise(parts[1] ?? "");
    if (path === "") continue;
    files.push(path);
    if (status.startsWith("D")) deleted.push(path);
  }
  return { files, deleted, renameOnly, renames };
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
    if (name === "node_modules" || name === ".git" || name === "dist") continue;
    const path = join(dir, name);
    const rel = relative(root, path).replaceAll("\\", "/");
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

function changeRange(root: string, env: NodeJS.ProcessEnv): { base: string; diff: string } {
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
  return { base, diff: git(root, ["diff", "--name-status", "--find-renames", `${base}...${head}`]) };
}

function showAt(root: string, rev: string, path: string): string | undefined {
  const result = spawnSync("git", ["show", `${rev}:${path}`], { cwd: root, encoding: "utf8" });
  if (result.status !== 0) return undefined;
  return result.stdout;
}

export function evidenceProblems(root: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const range = changeRange(root, env);
  const changes = parseNameStatus(range.diff);
  const renamedFrom = new Map(changes.renames.map((rename) => [rename.to, rename.from]));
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
      readBase: (path) => showAt(root, range.base, renamedFrom.get(path) ?? path),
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

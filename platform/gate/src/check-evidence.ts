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

const testModules = new Set(["node:test", "@playwright/test"]);

function localTestNames(source: ts.SourceFile): Set<string> {
  const names = new Set<string>(["test", "it"]);
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || statement.importClause === undefined) continue;
    if (!ts.isStringLiteral(statement.moduleSpecifier) || !testModules.has(statement.moduleSpecifier.text)) continue;
    const clause = statement.importClause;
    if (clause.name !== undefined) names.add(clause.name.text);
    const bindings = clause.namedBindings;
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      const imported = (element.propertyName ?? element.name).text;
      if (imported === "test" || imported === "it") names.add(element.name.text);
    }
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
  /** Reads the file at the change. When set, the file must contain a real test call. */
  readonly read?: (path: string) => string | undefined;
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
    if (removed.length > 0) {
      problems.push(
        `Fix: ${paths.join(", ")} changes ${team} source and this change deletes ${removed.join(", ")} without adding or changing a test for ${team}. Add or change a file under apis/${team}/tests/ or screens/${team}/tests/ that calls test() or it(). A deleted file, a rename, a comment or whitespace-only edit, or a file with no test call does not count.`,
      );
      continue;
    }
    problems.push(
      `Fix: ${paths.join(", ")} changes ${team} source and this change does not add or change a test for ${team}. Add or change a file under apis/${team}/tests/ or screens/${team}/tests/ that calls test() or it(). A deleted file, a rename, a comment or whitespace-only edit, or a file with no test call does not count.`,
    );
  }
  return problems;
}

export function parseNameStatus(text: string): {
  files: string[];
  deleted: string[];
  renameOnly: string[];
  renamedFrom: Record<string, string>;
} {
  const files: string[] = [];
  const deleted: string[] = [];
  const renameOnly: string[] = [];
  const renamedFrom: Record<string, string> = {};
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
      if (status.startsWith("R") && source !== "") renamedFrom[destination] = source;
      if (score === 100) renameOnly.push(destination);
      continue;
    }
    const path = normalise(parts[1] ?? "");
    if (path === "") continue;
    files.push(path);
    if (status.startsWith("D")) deleted.push(path);
  }
  return { files, deleted, renameOnly, renamedFrom };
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
  return { text: git(root, ["diff", "--name-status", "--find-renames", `${base}...${head}`]), base, head };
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
      previous: (path) => fileAt(root, mergeBase, changes.renamedFrom[path] ?? path),
    }),
  ];
}

if (isDirectRun(import.meta.url)) {
  try {
    const problems = evidenceProblems(repoRoot(import.meta.url));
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

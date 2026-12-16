import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, normalize, relative } from "node:path";
import ts from "typescript";

import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";

const areas = ["apis", "screens", "config/teams"];
const extensions = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"]);
const bannedIdentifierStrings = new Set(["getBuiltinModule", "createRequire", "eval"]);
const bannedIdentifiers = new Set([
  ...bannedIdentifierStrings,
  "Function",
  "process",
  "globalThis",
  "global",
]);
const bannedMembers: Readonly<Record<string, readonly string[]>> = {
  process: ["binding", "dlopen", "mainModule"],
  module: ["constructor"],
  globalThis: ["require"],
};

function readAllowedImports(start: string): readonly string[] {
  let dir = start;
  for (let hop = 0; hop < 8; hop += 1) {
    const path = join(dir, "config/allowed-imports.txt");
    if (existsSync(path)) {
      return readFileSync(path, "utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "" && !line.startsWith("#"));
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return [];
}

function teamOf(fileRel: string): string | undefined {
  const parts = fileRel.split("/");
  const area = parts[0];
  const team = parts[1];
  if ((area === "apis" || area === "screens") && team !== undefined && team !== "") return `${area}/${team}`;
  if (area === "config" && team === "teams" && parts[2] !== undefined && parts[2] !== "") {
    return `config/teams/${parts[2]}`;
  }
  return undefined;
}

function relativeStaysInTeam(fileRel: string, specifier: string): boolean {
  const team = teamOf(fileRel);
  if (team === undefined) return false;
  const resolved = normalize(join(dirname(fileRel), specifier)).replaceAll("\\", "/");
  if (resolved.split("/").includes("..")) return false;
  return resolved === team || resolved.startsWith(`${team}/`);
}

function specifierAllowed(fileRel: string, specifier: string, allowed: readonly string[]): boolean {
  if (specifier.startsWith(".")) return relativeStaysInTeam(fileRel, specifier);
  return allowed.some((entry) => specifier === entry || specifier.startsWith(`${entry}/`));
}

function scriptKind(file: string): ts.ScriptKind {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (file.endsWith(".js") || file.endsWith(".mjs") || file.endsWith(".cjs")) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function unwrap(expression: ts.Expression): ts.Expression {
  let current = expression;
  for (;;) {
    if (
      ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      ts.isNonNullExpression(current)
    ) {
      current = current.expression;
      continue;
    }
    return current;
  }
}

function isMetaTarget(expression: ts.Expression): boolean {
  const target = unwrap(expression);
  if (target.kind === ts.SyntaxKind.MetaProperty) return true;
  if (ts.isIdentifier(target)) return target.text === "meta";
  return ts.isPropertyAccessExpression(target) && target.name.text === "meta";
}

function moduleSpecifier(node: ts.Node): string | undefined {
  if (
    (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
    node.moduleSpecifier !== undefined &&
    ts.isStringLiteral(node.moduleSpecifier)
  ) {
    return node.moduleSpecifier.text;
  }
  if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
    const expression = node.moduleReference.expression;
    if (ts.isStringLiteral(expression)) return expression.text;
  }
  if (ts.isCallExpression(node)) {
    const called = unwrap(node.expression);
    if (ts.isIdentifier(called) && called.text === "require") {
      const argument = node.arguments[0];
      if (node.arguments.length === 1 && argument !== undefined && ts.isStringLiteral(argument)) return argument.text;
    }
  }
  return undefined;
}

function memberText(node: ts.PropertyAccessExpression | ts.ElementAccessExpression): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  const argument = node.argumentExpression;
  if (argument === undefined) return undefined;
  if (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument)) return argument.text;
  return undefined;
}

function bannedMember(node: ts.Node): string | undefined {
  if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return undefined;
  const object = unwrap(node.expression);
  if (!ts.isIdentifier(object)) return undefined;
  const members = bannedMembers[object.text];
  if (members === undefined) return undefined;
  const name = memberText(node);
  if (name === undefined || !members.includes(name)) return undefined;
  return `${object.text}.${name}`;
}

function collect(node: ts.Node, fileRel: string, allowed: readonly string[], found: Set<string>): void {
  if (ts.isIdentifier(node) && bannedIdentifiers.has(node.text)) found.add(node.text);
  if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && bannedIdentifierStrings.has(node.text)) {
    found.add(node.text);
  }
  if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && node.expression !== undefined) {
    const called = unwrap(node.expression);
    if (ts.isIdentifier(called) && called.text === "Function") found.add("Function(");
  }
  if (ts.isCallExpression(node)) {
    const called = unwrap(node.expression);
    if (ts.isIdentifier(called) && called.text === "require") {
      const argument = node.arguments[0];
      const plain = node.arguments.length === 1 && argument !== undefined && ts.isStringLiteral(argument);
      if (!plain) found.add("a computed require()");
    }
  }
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
    const argument = node.arguments[0];
    if (node.arguments.length !== 1 || argument === undefined || !ts.isStringLiteral(argument)) {
      found.add("a computed import()");
    } else if (!specifierAllowed(fileRel, argument.text, allowed)) {
      found.add(argument.text);
    }
  }
  const specifier = moduleSpecifier(node);
  if (specifier !== undefined && !specifierAllowed(fileRel, specifier, allowed)) found.add(specifier);
  if (ts.isPropertyAccessExpression(node) && node.name.text === "resolve" && isMetaTarget(node.expression)) {
    found.add("import.meta.resolve");
  }
  if (ts.isElementAccessExpression(node) && isMetaTarget(node.expression)) found.add("meta[");
  const member = bannedMember(node);
  if (member !== undefined) found.add(member);
  ts.forEachChild(node, (child) => collect(child, fileRel, allowed, found));
}

function walk(dir: string, root: string, files: string[]): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules") continue;
    const path = join(dir, name);
    const rel = relative(root, path);
    if (rel === "platform/gate/fixtures" || rel.startsWith("platform/gate/fixtures/")) continue;
    if (statSync(path).isDirectory()) {
      walk(path, root, files);
      continue;
    }
    if (extensions.has(extname(name))) files.push(path);
  }
}

function fix(display: string, name: string): string {
  return `Fix: ${display} uses ${name}. That can load another team's internal file without a static import. This ban applies to team folders only (apis/, screens/, and config/teams/), not platform/. Use the public entry point (apis/<team>/src/index.ts or screens/<team>/src/index.ts).`;
}

export function dynamicBypassProblems(root: string): string[] {
  const files: string[] = [];
  for (const area of areas) walk(join(root, area), root, files);
  const allowed = readAllowedImports(root);
  const problems: string[] = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(file));
    const found = new Set<string>();
    const display = relative(root, file).replaceAll("\\", "/");
    collect(source, display, allowed, found);
    for (const name of found) problems.push(fix(display, name));
  }
  return problems;
}

if (isDirectRun(import.meta.url)) {
  const problems = dynamicBypassProblems(repoRoot(import.meta.url));
  if (problems.length === 0) {
    console.log("dynamic: ok");
  } else {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
}

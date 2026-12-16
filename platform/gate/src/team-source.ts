import { extname } from "node:path";
import ts from "typescript";

import { PROTOTYPE_ESCAPE_NAMES } from "../../../spikes/runtime/src/banned-identifiers.ts";

const bannedIdentifierStrings = new Set(["getBuiltinModule", "createRequire", "eval"]);

const bannedIdentifiers = new Set<string>([
  ...bannedIdentifierStrings,
  "Function",
  "process",
  "globalThis",
  "global",
  "require",
  "module",
  "exports",
  ...PROTOTYPE_ESCAPE_NAMES,
]);

export const sourceExtensions = new Set([".ts", ".tsx"]);
export const dataExtensions = new Set([".json", ".yaml"]);

const parsedExtensions = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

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
  const parts = fileRel.split("/");
  parts.pop();
  for (const segment of specifier.replaceAll("\\", "/").split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  if (parts.includes("..") || parts.includes("")) return false;
  const resolved = parts.join("/");
  return resolved === team || resolved.startsWith(`${team}/`);
}

function specifierAllowed(fileRel: string, specifier: string, allowed: readonly string[]): boolean {
  if (specifier.startsWith(".")) return relativeStaysInTeam(fileRel, specifier);
  return allowed.includes(specifier);
}

function isMetaTarget(expression: ts.Expression): boolean {
  const target = unwrap(expression);
  if (target.kind === ts.SyntaxKind.MetaProperty) return true;
  if (ts.isIdentifier(target)) return target.text === "meta";
  return ts.isPropertyAccessExpression(target) && target.name.text === "meta";
}

function literalKey(node: ts.Expression | undefined): string | undefined {
  if (node === undefined) return undefined;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return undefined;
}

function isNumericKey(node: ts.Expression | undefined): boolean {
  return node !== undefined && (ts.isNumericLiteral(node) || ts.isBigIntLiteral(node));
}

function isRequireCallee(expression: ts.Expression): boolean {
  const called = unwrap(expression);
  if (ts.isIdentifier(called)) return called.text === "require";
  if (ts.isPropertyAccessExpression(called)) return called.name.text === "require";
  if (ts.isElementAccessExpression(called)) return literalKey(called.argumentExpression) === "require";
  return false;
}

function accessName(node: ts.PropertyAccessExpression | ts.ElementAccessExpression): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  return literalKey(node.argumentExpression);
}

function noteConstructor(
  node: ts.PropertyAccessExpression | ts.ElementAccessExpression,
  found: Set<string>,
): void {
  const name = accessName(node);
  if (name !== "constructor") return;
  const object = unwrap(node.expression);
  found.add(ts.isIdentifier(object) ? `${object.text}.constructor` : "constructor");
}

function noteBannedObject(
  node: ts.PropertyAccessExpression | ts.ElementAccessExpression,
  found: Set<string>,
): void {
  const object = unwrap(node.expression);
  if (!ts.isIdentifier(object) || !bannedIdentifiers.has(object.text)) return;
  const name = accessName(node);
  if (name !== undefined) found.add(`${object.text}.${name}`);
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
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
    found.add("a dynamic import()");
    const argument = node.arguments[0];
    if (node.arguments.length !== 1 || argument === undefined || !ts.isStringLiteral(argument)) {
      found.add("a computed import()");
    } else if (!specifierAllowed(fileRel, argument.text, allowed)) {
      found.add(argument.text);
    }
  }
  if (ts.isCallExpression(node) && isRequireCallee(node.expression)) {
    found.add("require");
    const argument = node.arguments[0];
    if (node.arguments.length !== 1 || argument === undefined || !ts.isStringLiteral(argument)) {
      found.add("a computed require()");
    } else if (!specifierAllowed(fileRel, argument.text, allowed)) {
      found.add(argument.text);
    }
  }
  if (ts.isImportEqualsDeclaration(node)) found.add("require");
  if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier !== undefined) {
    if (!ts.isStringLiteral(node.moduleSpecifier)) found.add("a computed import()");
    else if (!specifierAllowed(fileRel, node.moduleSpecifier.text, allowed)) found.add(node.moduleSpecifier.text);
  }
  if (ts.isPropertyAccessExpression(node) && node.name.text === "resolve" && isMetaTarget(node.expression)) {
    found.add("import.meta.resolve");
  }
  if (ts.isElementAccessExpression(node) && isMetaTarget(node.expression)) found.add("meta[");
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    noteConstructor(node, found);
    noteBannedObject(node, found);
    if (ts.isElementAccessExpression(node)) {
      const key = literalKey(node.argumentExpression);
      if (key === undefined && !isNumericKey(node.argumentExpression)) found.add("a computed element access");
      if (key !== undefined && bannedIdentifiers.has(key)) found.add(key);
    }
  }
  ts.forEachChild(node, (child) => collect(child, fileRel, allowed, found));
}

export function teamSourceFindings(text: string, fileRel: string, allowed: readonly string[]): string[] {
  const found = new Set<string>();
  const extension = extname(fileRel);
  if (!sourceExtensions.has(extension)) {
    found.add(extension === "" ? "an extensionless file" : `a ${extension} file`);
  }
  if (!parsedExtensions.has(extension)) return [...found];
  const source = ts.createSourceFile(fileRel, text, ts.ScriptTarget.Latest, true, scriptKind(fileRel));
  collect(source, fileRel, allowed, found);
  return [...found];
}

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import ts from "typescript";

const TIMER_NAMES = new Set(["setTimeout", "setInterval", "setImmediate", "queueMicrotask"]);
const TIMER_MODULES = new Set(["node:timers", "timers", "node:timers/promises", "timers/promises"]);
const ALLOWED_FILE = "scheduler.ts";
const ALLOWED_FUNCTION = "nodeSchedule";

export interface TimerHit {
  file: string;
  line: number;
  column: number;
  text: string;
}

interface Inspection {
  hits: TimerHit[];
  allowedFunctions: number;
}

function literalText(node: ts.Node | undefined): string | undefined {
  if (!node) return undefined;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return undefined;
}

function isTimerName(name: string): boolean {
  return TIMER_NAMES.has(name) || name === "nextTick";
}

function isPlainStringLiteral(node: ts.Node | undefined): boolean {
  return node !== undefined && ts.isStringLiteral(node);
}

function isGlobalOrProcess(expression: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(expression)) return isGlobalOrProcess(expression.expression);
  if (ts.isIdentifier(expression)) return expression.text === "globalThis" || expression.text === "process";
  if (ts.isPropertyAccessExpression(expression)) {
    return expression.name.text === "globalThis" || expression.name.text === "process";
  }
  return false;
}

/**
 * Reads one TypeScript file as text and walks its syntax tree.
 * It does not import the file and it does not execute it.
 * Timer names are allowed only inside `nodeSchedule` in `scheduler.ts`.
 */
export function inspectTimerSource(sourceText: string, fileName: string): Inspection {
  const source = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const hits: TimerHit[] = [];
  let allowedFunctions = 0;
  const allowedFile = fileName.replaceAll("\\", "/") === ALLOWED_FILE;

  const record = (node: ts.Node, text: string): void => {
    const position = source.getLineAndCharacterOfPosition(node.getStart(source));
    hits.push({ file: fileName, line: position.line + 1, column: position.character + 1, text });
  };

  const visit = (node: ts.Node, inAllowed: boolean): void => {
    let allowed = inAllowed;
    if (ts.isFunctionDeclaration(node) && node.name?.text === ALLOWED_FUNCTION && allowedFile) {
      allowedFunctions += 1;
      allowed = true;
    }

    if (!allowed && (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))) {
      const specifierNode = node.moduleSpecifier;
      const specifier = literalText(specifierNode);
      if (specifierNode && specifier && TIMER_MODULES.has(specifier)) record(specifierNode, specifier);
    }

    if (!allowed && ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const specifier = literalText(node.moduleReference.expression);
      if (specifier && TIMER_MODULES.has(specifier)) record(node.moduleReference.expression, specifier);
    }

    if (!allowed && ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const specifier = literalText(node.arguments[0]);
      if (specifier && TIMER_MODULES.has(specifier)) record(node.arguments[0]!, specifier);
    }

    if (
      !allowed &&
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "require"
    ) {
      const specifier = literalText(node.arguments[0]);
      if (specifier && TIMER_MODULES.has(specifier)) record(node.arguments[0]!, specifier);
    }

    if (ts.isIdentifier(node) && (node.text === "eval" || node.text === "Function")) {
      record(node, node.text);
    } else if (!allowed && ts.isIdentifier(node) && isTimerName(node.text)) {
      record(node, node.text);
    }

    if (!allowed && ts.isPropertyAccessExpression(node) && node.name.text === "nextTick") {
      const objectName = ts.isIdentifier(node.expression)
        ? node.expression.text
        : ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name.text
          : "";
      if (objectName === "process") record(node, "process.nextTick");
    }

    if (ts.isElementAccessExpression(node)) {
      if (isGlobalOrProcess(node.expression) && !isPlainStringLiteral(node.argumentExpression)) {
        record(node, "computed");
      } else if (!allowed) {
        const key = literalText(node.argumentExpression);
        if (key && isTimerName(key)) record(node, `["${key}"]`);
      }
    }

    ts.forEachChild(node, (child) => visit(child, allowed));
  };

  visit(source, false);
  return { hits, allowedFunctions };
}

export function findTimerUses(sourceText: string, fileName: string): TimerHit[] {
  return inspectTimerSource(sourceText, fileName).hits;
}

export function scanTimerSources(root: string): TimerHit[] {
  const files: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts")) files.push(full);
    }
  };
  walk(root);
  const hits: TimerHit[] = [];
  let allowedFunctions = 0;
  for (const file of files.sort()) {
    const relative = path.relative(root, file).replaceAll("\\", "/");
    const inspection = inspectTimerSource(readFileSync(file, "utf8"), relative);
    hits.push(...inspection.hits);
    allowedFunctions += inspection.allowedFunctions;
  }
  if (allowedFunctions !== 1) {
    hits.unshift({
      file: ALLOWED_FILE,
      line: 1,
      column: 1,
      text: `expected one ${ALLOWED_FUNCTION} function, found ${allowedFunctions}`,
    });
  }
  return hits;
}

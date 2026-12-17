import ts from "typescript";

import { PROTOTYPE_ESCAPE_NAMES } from "./banned-identifiers.js";
import { fileURLToPath, path, readdirSync, readFileSync } from "./scheduler.js";

const TIMER_NAMES = new Set(["setTimeout", "setInterval", "setImmediate", "queueMicrotask"]);
const BANNED_GLOBALS = new Set(["globalThis", "global", "process", "window", "self", "eval", "Function"]);
const BLOCKED_BINDINGS = new Set(["require", "createRequire"]);
const NODE_BUILTIN_ROOTS = new Set([
  "assert",
  "async_hooks",
  "buffer",
  "child_process",
  "cluster",
  "console",
  "constants",
  "crypto",
  "dgram",
  "diagnostics_channel",
  "dns",
  "domain",
  "events",
  "fs",
  "http",
  "http2",
  "https",
  "inspector",
  "module",
  "net",
  "os",
  "path",
  "perf_hooks",
  "process",
  "punycode",
  "querystring",
  "readline",
  "repl",
  "sqlite",
  "stream",
  "string_decoder",
  "sys",
  "test",
  "timers",
  "tls",
  "trace_events",
  "tty",
  "url",
  "util",
  "v8",
  "vm",
  "wasi",
  "worker_threads",
  "zlib",
]);

/** Packages imported from spikes/runtime/src today. Node built-ins are not in this list. */
export const ALLOWED_PACKAGES = [
  "@trio/runtime",
  "@a2a-js/sdk",
  "@modelcontextprotocol/sdk/client/index.js",
  "@modelcontextprotocol/sdk/client/stdio.js",
  "@modelcontextprotocol/sdk/client/streamableHttp.js",
  "@opentelemetry/api",
  "@opentelemetry/exporter-trace-otlp-http",
  "@opentelemetry/sdk-trace",
  "@a2a-js/sdk/server",
  "@a2a-js/sdk/server/express",
  "@aws-sdk/client-bedrock-runtime",
  "@aws-sdk/credential-providers",
  "@google/adk",
  "ajv/dist/2020.js",
  "express",
  "typescript",
  "yaml",
  "zod",
] as const;

/** Node built-ins scheduler.ts imports, and the only built-ins that file may import. */
export const SCHEDULER_BUILTINS = [
  "node:child_process",
  "node:crypto",
  "node:fs",
  "node:http",
  "node:net",
  "node:path",
  "node:sqlite",
  "node:url",
] as const;

const ALLOWED_PACKAGE_SET = new Set<string>(ALLOWED_PACKAGES);
const SCHEDULER_BUILTIN_SET = new Set<string>(SCHEDULER_BUILTINS);

/** The one file allowed to name a global. Timer checks still apply inside it. */
export const ALLOWED_FILE = "scheduler.ts";

/**
 * The directory that contains pnpm-workspace.yaml and the root package.json.
 * Walks up from a file or directory. A relative ../ count is not a root.
 */
export function repoRoot(start: string): string {
  let dir = start.startsWith("file:") ? path.dirname(fileURLToPath(start)) : start;
  for (;;) {
    const workspace = path.join(dir, "pnpm-workspace.yaml");
    const manifest = path.join(dir, "package.json");
    try {
      readFileSync(workspace);
      readFileSync(manifest);
      return dir;
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      const parent = path.dirname(dir);
      if (parent === dir) {
        throw new Error(`repo root not found from ${start}. pnpm-workspace.yaml was not found.`);
      }
      dir = parent;
    }
  }
}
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

/**
 * Folds a string constant, including `"con" + "structor"` and a const
 * initialized to one. A later assignment is folded too. A name that is
 * assigned `"constructor"` at any write stays a constructor key. A key that
 * does not fold, such as `items[i]`, stays unresolved. The team scan rejects
 * only the resolved escape, so an ordinary index stays legal.
 */
function foldString(node: ts.Node | undefined, constants: ReadonlyMap<string, string>): string | undefined {
  if (!node) return undefined;
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  if (ts.isStringLiteral(current) || ts.isNoSubstitutionTemplateLiteral(current)) return current.text;
  if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = foldString(current.left, constants);
    const right = foldString(current.right, constants);
    if (left !== undefined && right !== undefined) return left + right;
  }
  if (ts.isIdentifier(current)) return constants.get(current.text);
  if (ts.isTemplateExpression(current)) {
    let text = current.head.text;
    for (const span of current.templateSpans) {
      const value = foldString(span.expression, constants);
      if (value === undefined) return undefined;
      text += value + span.literal.text;
    }
    return text;
  }
  return undefined;
}

function constStrings(source: ts.SourceFile): { constants: Map<string, string>; constructorKeys: Set<string> } {
  const constants = new Map<string, string>();
  const constructorKeys = new Set<string>();
  const note = (name: string, value: string | undefined): void => {
    if (value === "constructor") constructorKeys.add(name);
    if (value === undefined) {
      constants.delete(name);
      return;
    }
    const previous = constants.get(name);
    if (previous !== undefined && previous !== value) {
      constants.delete(name);
      return;
    }
    constants.set(name, value);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      note(node.name.text, foldString(node.initializer, constants));
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left)
    ) {
      note(node.left.text, foldString(node.right, constants));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { constants, constructorKeys };
}

const CONSTRUCTOR_OBJECTS = new Set(["process", "globalThis", "global", "module", "exports"]);

function constructorObject(expression: ts.Expression): string | undefined {
  let current: ts.Expression = expression;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return ts.isIdentifier(current) && CONSTRUCTOR_OBJECTS.has(current.text) ? current.text : undefined;
}

function foldedKey(
  expression: ts.Expression | undefined,
  constants: ReadonlyMap<string, string>,
  constructorKeys: ReadonlySet<string>,
): string | undefined {
  if (expression !== undefined && ts.isIdentifier(expression) && constructorKeys.has(expression.text)) return "constructor";
  return foldString(expression, constants);
}

function bindingConstructor(
  element: ts.BindingElement,
  constants: ReadonlyMap<string, string>,
  constructorKeys: ReadonlySet<string>,
): boolean {
  if (!ts.isObjectBindingPattern(element.parent)) return false;
  const prop = element.propertyName;
  const key =
    prop !== undefined && ts.isComputedPropertyName(prop)
      ? foldedKey(prop.expression, constants, constructorKeys)
      : prop !== undefined && (ts.isIdentifier(prop) || ts.isStringLiteral(prop) || ts.isNumericLiteral(prop))
        ? prop.text
        : ts.isIdentifier(element.name)
          ? element.name.text
          : undefined;
  return key === "constructor";
}

function scriptKind(fileName: string): ts.ScriptKind {
  if (fileName.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (fileName.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (fileName.endsWith(".js") || fileName.endsWith(".mjs") || fileName.endsWith(".cjs")) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function isTimerName(name: string): boolean {
  return TIMER_NAMES.has(name) || name === "nextTick";
}

function isPlainSpecifier(node: ts.Node | undefined): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral {
  return !!node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node));
}

function staysInSrc(fileName: string, specifier: string): boolean {
  const normalised = specifier.replaceAll("\\", "/");
  if (!normalised.startsWith("./") && !normalised.startsWith("../")) return false;
  const parts = fileName.replaceAll("\\", "/").split("/");
  parts.pop();
  for (const segment of normalised.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return false;
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return true;
}

function isNodeBuiltin(specifier: string): boolean {
  const bare = specifier.startsWith("node:") ? specifier.slice("node:".length) : specifier;
  if (specifier.startsWith("node:")) return bare.length > 0;
  const root = bare.split("/")[0];
  return NODE_BUILTIN_ROOTS.has(root);
}

/**
 * Reads one TypeScript file as text and walks its syntax tree.
 * It does not import the file and it does not execute it.
 * Timer names are allowed only inside `nodeSchedule` in `scheduler.ts`.
 * Every module specifier must be a plain string: a relative path that stays
 * inside this tree, or a package in ALLOWED_PACKAGES. A Node built-in is
 * allowed only in scheduler.ts, and only when SCHEDULER_BUILTINS names it.
 */
export function inspectTimerSource(
  sourceText: string,
  fileName: string,
  scope: "runtime" | "team" = "runtime",
): Inspection {
  const source = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, scriptKind(fileName));
  const hits: TimerHit[] = [];
  let allowedFunctions = 0;
  const allowedFile = fileName.replaceAll("\\", "/") === ALLOWED_FILE;
  const { constants, constructorKeys } = constStrings(source);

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

    const noteSpecifier = (specifierNode: ts.Node | undefined): void => {
      if (!isPlainSpecifier(specifierNode)) {
        if (specifierNode) record(specifierNode, "non-literal");
        return;
      }
      const specifier = specifierNode.text;
      if (isNodeBuiltin(specifier)) {
        if (allowedFile && SCHEDULER_BUILTIN_SET.has(specifier)) return;
        record(specifierNode, specifier);
        return;
      }
      if (staysInSrc(fileName, specifier)) return;
      if (ALLOWED_PACKAGE_SET.has(specifier)) return;
      record(specifierNode, specifier);
    };

    if (scope === "runtime" && (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      noteSpecifier(node.moduleSpecifier);
    }

    if (scope === "runtime" && ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      noteSpecifier(node.moduleReference.expression);
    }

    if (scope === "runtime" && ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      noteSpecifier(node.arguments[0]);
    }

    if (scope === "runtime" && ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "require") {
      noteSpecifier(node.arguments[0]);
    }

    if (scope === "runtime" && ts.isIdentifier(node)) {
      const name = node.text;
      if (BLOCKED_BINDINGS.has(name)) {
        record(node, name);
      } else if (BANNED_GLOBALS.has(name)) {
        if (!allowedFile) record(node, name);
      } else if (!allowed && isTimerName(name)) {
        record(node, name);
      }
    }

    if (ts.isIdentifier(node) && PROTOTYPE_ESCAPE_NAMES.has(node.text)) {
      record(node, node.text);
    }

    if (ts.isBindingElement(node) && bindingConstructor(node, constants, constructorKeys)) {
      record(node, "constructor");
    }

    if (ts.isPropertyAccessExpression(node) && node.name.text === "constructor") {
      record(node, "constructor");
      const object = constructorObject(node.expression);
      if (object !== undefined) record(node, `${object}.constructor`);
    }

    if (scope === "runtime" && !allowed && ts.isPropertyAccessExpression(node) && node.name.text === "nextTick") {
      const objectName = ts.isIdentifier(node.expression)
        ? node.expression.text
        : ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name.text
          : "";
      if (objectName === "process") record(node, "process.nextTick");
    }

    if (ts.isElementAccessExpression(node)) {
      const key = foldedKey(node.argumentExpression, constants, constructorKeys);
      const numeric =
        !!node.argumentExpression &&
        (ts.isNumericLiteral(node.argumentExpression) || ts.isBigIntLiteral(node.argumentExpression));
      if (key === "constructor") record(node, "constructor");
      if (key !== undefined && PROTOTYPE_ESCAPE_NAMES.has(key)) record(node, key);
      if (scope === "runtime") {
        if (!key && !numeric && !allowedFile) record(node.argumentExpression ?? node, "non-literal");
        else if (key && !allowed && isTimerName(key)) record(node, `["${key}"]`);
        else if (key && key !== "constructor" && !allowedFile && BANNED_GLOBALS.has(key)) record(node, key);
      }
    }

    if (scope === "team") {
      ts.forEachChild(node, (child) => visit(child, false));
      return;
    }

    ts.forEachChild(node, (child) => visit(child, allowed));
  };

  visit(source, false);
  return { hits, allowedFunctions };
}

export function findTimerUses(sourceText: string, fileName: string): TimerHit[] {
  return inspectTimerSource(sourceText, fileName).hits;
}

function sourceFiles(root: string, accept: (name: string) => boolean): string[] {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new Error(`scan root does not exist: ${root}`);
    throw error;
  }
  const files: string[] = [];
  const walk = (directory: string, dirents: typeof entries): void => {
    for (const entry of dirents) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full, readdirSync(full, { withFileTypes: true }));
      else if (accept(entry.name)) files.push(full);
    }
  };
  walk(root, entries);
  if (files.length === 0) throw new Error(`scan root contains no files: ${root}`);
  return files;
}

export function scanTimerSources(root: string): TimerHit[] {
  const files = sourceFiles(root, (name) => name.endsWith(".ts"));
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

const teamSourceName = /\.(?:ts|tsx|js|jsx|cjs|mjs|mts|cts)$/;

export function scanConstructorSources(root: string): TimerHit[] {
  const files = sourceFiles(root, (name) => teamSourceName.test(name));
  const hits: TimerHit[] = [];
  for (const file of files.sort()) {
    const relative = path.relative(root, file).replaceAll("\\", "/");
    hits.push(...inspectTimerSource(readFileSync(file, "utf8"), relative, "team").hits);
  }
  return hits;
}

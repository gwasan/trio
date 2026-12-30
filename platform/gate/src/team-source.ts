import ts from "typescript";

import { PROTOTYPE_ESCAPE_NAMES } from "../../agent-runtime/src/escapes.ts";
import { constructorHitNames } from "./constructor-scan.ts";
import { TEAM_NAME } from "./teams.ts";
import {
  areaRules,
  builtinPermits,
  builtinsForFile,
  classify,
  specifierMatches,
  type AreaRules,
  type FileClass,
} from "./stack-profile.ts";

/**
 * Team folders are checked by structure, not by a scan for banned words.
 *
 * A team file may import its own folder, another team's public entry from
 * that package's stack profile, or a specifier listed in
 * config/allowed-imports.txt. Timer and I/O bindings are resolved with the
 * TypeScript binder: an alias, a rename, whitespace, or a comment does not
 * hide the binding.
 *
 * One rule stays because the compiler cannot resolve it. A computed element
 * access has no literal key, so the property it reads is unknown. That access
 * is rejected. A class constructor declaration is not an element access.
 * Constructor reads are reported by scanConstructorSources, the same function
 * the timer scan runs.
 *
 * spikes/runtime still names setTimeout in its own scanner. That scan allows
 * the call only inside nodeSchedule in scheduler.ts, and the runtime tree is
 * not this check. A team folder has no such exception.
 */

export const STRUCTURAL_RULES = [
  "import-boundary",
  "dynamic-import",
  "require",
  "source-extension",
  "constructor",
  "unresolved-element",
  "meta-resolve",
  "timers",
  "io",
] as const;

export type StructuralRule = (typeof STRUCTURAL_RULES)[number];

export const KEPT_RULES: readonly { readonly rule: StructuralRule; readonly why: string }[] = [
  {
    rule: "unresolved-element",
    why: "A computed element access has no literal key, so the TypeScript compiler cannot resolve the property. The access stays rejected.",
  },
];

export const sourceExtensions = new Set(areaRules("plain", "api").sourceExtensions);
export const dataExtensions = new Set(areaRules("plain", "api").dataExtensions);

export type StackLookup = (fileRel: string) => string;

const parsedExtensions = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

const TIMER_NAMES = new Set(["setTimeout", "setInterval", "setImmediate", "queueMicrotask", "nextTick"]);
const TIMER_MODULES = new Set(["node:timers", "timers", "node:timers/promises", "timers/promises"]);
const IO_GLOBALS = new Set(["process", "globalThis", "global", "eval", "Function", "Reflect", "module", "exports"]);
const ESCAPE_METHODS = new Set([
  "getBuiltinModule",
  "createRequire",
  "binding",
  "dlopen",
  "mainModule",
  ...[...PROTOTYPE_ESCAPE_NAMES].filter((name) => name !== "Reflect"),
]);

interface Finding {
  rule: StructuralRule;
  name: string;
}

type Cap =
  | { readonly kind: "timer"; readonly name: string }
  | { readonly kind: "require"; readonly name: string }
  | { readonly kind: "io"; readonly name: string };

export interface TeamFile {
  readonly fileRel: string;
  readonly text: string;
}

function scriptKind(file: string): ts.ScriptKind {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (file.endsWith(".js") || file.endsWith(".mjs") || file.endsWith(".cjs")) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function extensionOf(fileRel: string): string {
  const slash = fileRel.lastIndexOf("/");
  const base = slash === -1 ? fileRel : fileRel.slice(slash + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot);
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

function isNumericKey(node: ts.Expression | undefined): boolean {
  return node !== undefined && (ts.isNumericLiteral(node) || ts.isBigIntLiteral(node));
}

export function locateTeam(fileRel: string): { prefix: string; area: string; team: string } | undefined {
  const parts = fileRel.split("/");
  for (let index = 0; index < parts.length - 1; index += 1) {
    const marker = parts[index];
    const team = parts[index + 1];
    const packageArea = parts[index + 2];
    if (
      marker === "apps" &&
      team !== undefined &&
      team !== "" &&
      TEAM_NAME.test(team) &&
      (packageArea === "api" || packageArea === "web")
    ) {
      return { prefix: parts.slice(0, index).join("/"), area: packageArea, team };
    }
    const owned = parts[index + 2];
    if (marker === "config" && team === "teams" && owned !== undefined && owned !== "" && TEAM_NAME.test(owned)) {
      return { prefix: parts.slice(0, index).join("/"), area: "config/teams", team: owned };
    }
  }
  return undefined;
}

export function teamRelative(
  fileRel: string,
  located: { prefix: string; area: string; team: string } | undefined,
): string {
  if (located === undefined) return fileRel;
  const tail = located.area === "config/teams" ? `config/teams/${located.team}/` : `apps/${located.team}/${located.area}/`;
  const marker = located.prefix === "" ? tail : `${located.prefix}/${tail}`;
  return fileRel.startsWith(marker) ? fileRel.slice(marker.length) : fileRel;
}

export function rulesForTeamFile(
  fileRel: string,
  stackId: string,
): { readonly rules: AreaRules; readonly relative: string } {
  const located = locateTeam(fileRel);
  const area = located?.area === "web" ? "web" : "api";
  const stack = located?.area === "api" || located?.area === "web" ? stackId : "plain";
  return { rules: areaRules(stack, area), relative: teamRelative(fileRel, located) };
}

export function teamFileClass(fileRel: string, stackId: string): FileClass {
  const located = locateTeam(fileRel);
  if (located?.area === "config/teams" && extensionOf(fileRel) === ".md") return "data";
  const context = rulesForTeamFile(fileRel, stackId);
  return classify(context.relative, context.rules);
}

function resolvedRelative(fileRel: string, specifier: string): string | undefined {
  const parts = fileRel.split("/");
  parts.pop();
  for (const segment of specifier.replaceAll("\\", "/").split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return undefined;
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  if (parts.includes("..") || parts.includes("")) return undefined;
  return parts.join("/");
}

function relativeStaysInTeam(fileRel: string, specifier: string): boolean {
  const here = locateTeam(fileRel);
  const target = resolvedRelative(fileRel, specifier);
  if (here === undefined || target === undefined) return false;
  const there = locateTeam(target);
  if (there === undefined) return false;
  return here.prefix === there.prefix && here.team === there.team;
}

function isPublicEntry(target: string, stackFor: StackLookup): boolean {
  const there = locateTeam(target);
  if (there === undefined || (there.area !== "api" && there.area !== "web")) return false;
  const relative = teamRelative(target, there);
  const entries = areaRules(stackFor(target), there.area).publicEntries;
  if (entries.files.includes(relative)) return true;
  return entries.directories.some((dir) => relative === dir || relative.startsWith(`${dir}/`));
}

function specifierAllowed(
  fileRel: string,
  specifier: string,
  allowed: readonly string[],
  prefixes: readonly string[],
  stackFor: StackLookup,
): boolean {
  if (!specifier.startsWith(".")) return specifierMatches(specifier, allowed, prefixes);
  if (relativeStaysInTeam(fileRel, specifier)) return true;
  const target = resolvedRelative(fileRel, specifier);
  return target !== undefined && isPublicEntry(target, stackFor);
}

function isTimerModule(specifier: string): boolean {
  return TIMER_MODULES.has(specifier);
}

function capFromImport(
  specifier: string,
  exportName: string,
  allowed: readonly string[],
  prefixes: readonly string[],
): Cap | undefined {
  if (TIMER_NAMES.has(exportName)) return { kind: "timer", name: exportName };
  if (isTimerModule(specifier)) return { kind: "timer", name: exportName === "*" || exportName === "default" ? "setTimeout" : exportName };
  if (specifier.startsWith(".")) return undefined;
  if (specifierMatches(specifier, allowed, prefixes)) return undefined;
  if (exportName === "require" || exportName === "createRequire") return { kind: "require", name: exportName };
  if (exportName === "*" || exportName === "default") return { kind: "io", name: specifier };
  if (ESCAPE_METHODS.has(exportName) || IO_GLOBALS.has(exportName)) return { kind: "io", name: exportName };
  return { kind: "io", name: exportName };
}

function ioBinding(name: string | undefined): name is string {
  return (
    name === "process" ||
    name === "globalThis" ||
    name === "global" ||
    name === "module" ||
    name === "exports" ||
    name === "Reflect"
  );
}

function propertyCap(object: Cap | undefined, prop: string): Cap | undefined {
  if (TIMER_NAMES.has(prop)) return { kind: "timer", name: prop };
  if (prop === "require" || prop === "createRequire") {
    const base = object?.kind === "io" ? object.name : undefined;
    if (ioBinding(base)) return { kind: "require", name: `${base}.${prop}` };
    return { kind: "require", name: prop };
  }
  const base = object?.kind === "io" ? object.name : undefined;
  const qualified = ioBinding(base);
  if (ESCAPE_METHODS.has(prop)) {
    if (qualified && base !== undefined) return { kind: "io", name: `${base}.${prop}` };
    return { kind: "io", name: prop };
  }
  if (object?.kind === "timer") return object;
  if (object?.kind === "require") return object;
  if (object?.kind === "io" && qualified && base !== undefined) return { kind: "io", name: `${base}.${prop}` };
  if (object?.kind === "io") return object;
  return undefined;
}

function capabilityByName(name: string): Cap | undefined {
  if (TIMER_NAMES.has(name)) return { kind: "timer", name };
  if (name === "require" || name === "createRequire") return { kind: "require", name };
  if (IO_GLOBALS.has(name) || ESCAPE_METHODS.has(name)) return { kind: "io", name };
  return undefined;
}

function moduleSpecifierText(node: ts.Node): string | undefined {
  let current: ts.Node | undefined = node;
  while (current !== undefined) {
    if (
      (ts.isImportDeclaration(current) || ts.isExportDeclaration(current)) &&
      current.moduleSpecifier !== undefined &&
      ts.isStringLiteral(current.moduleSpecifier)
    ) {
      return current.moduleSpecifier.text;
    }
    if (ts.isImportEqualsDeclaration(current) && ts.isExternalModuleReference(current.moduleReference)) {
      const expr = current.moduleReference.expression;
      if (ts.isStringLiteral(expr)) return expr.text;
    }
    current = current.parent;
  }
  return undefined;
}

function bindingInitializer(element: ts.BindingElement): ts.Expression | undefined {
  const pattern = element.parent;
  if (!ts.isObjectBindingPattern(pattern) && !ts.isArrayBindingPattern(pattern)) return undefined;
  const parent = pattern.parent;
  if (ts.isVariableDeclaration(parent)) return parent.initializer;
  if (ts.isBindingElement(parent)) return bindingInitializer(parent);
  return undefined;
}

function bindingProperty(element: ts.BindingElement): string | undefined {
  if (element.propertyName !== undefined && ts.isIdentifier(element.propertyName)) return element.propertyName.text;
  if (element.propertyName !== undefined && ts.isStringLiteral(element.propertyName)) return element.propertyName.text;
  if (ts.isIdentifier(element.name)) return element.name.text;
  return undefined;
}

function isTypePosition(node: ts.Node): boolean {
  let current: ts.Node | undefined = node.parent;
  while (current !== undefined) {
    if (ts.isTypeNode(current)) return true;
    current = current.parent;
  }
  return false;
}

function isSkippedIdentifier(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (parent === undefined) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
  if (ts.isPropertyDeclaration(parent) && parent.name === node) return true;
  if (ts.isPropertySignature(parent) && parent.name === node) return true;
  if (ts.isMethodDeclaration(parent) && parent.name === node) return true;
  if (ts.isMethodSignature(parent) && parent.name === node) return true;
  if (ts.isParameter(parent) && parent.name === node) return true;
  if (ts.isFunctionDeclaration(parent) && parent.name === node) return true;
  if (ts.isFunctionExpression(parent) && parent.name === node) return true;
  if (ts.isClassDeclaration(parent) && parent.name === node) return true;
  if (ts.isClassExpression(parent) && parent.name === node) return true;
  if (ts.isVariableDeclaration(parent) && parent.name === node) return true;
  if (ts.isBindingElement(parent) && parent.name === node) return true;
  if (ts.isImportSpecifier(parent)) return true;
  if (ts.isImportClause(parent) && parent.name === node) return true;
  if (ts.isNamespaceImport(parent)) return true;
  if (ts.isExportSpecifier(parent)) return true;
  return false;
}

function isImportMeta(expression: ts.Expression): boolean {
  const target = unwrap(expression);
  return ts.isMetaProperty(target) && target.keywordToken === ts.SyntaxKind.ImportKeyword;
}

interface Session {
  checker: ts.TypeChecker;
  fileNames: ReadonlySet<string>;
  allowed: readonly string[];
  prefixes: readonly string[];
  builtins: ReturnType<typeof builtinsForFile>;
  imported: ReadonlySet<string>;
  disabled: ReadonlySet<string>;
  fileRel: string;
  found: Map<string, Finding>;
  constants: ReadonlyMap<string, string>;
  stackFor: StackLookup;
}

function foldString(node: ts.Node | undefined, constants: ReadonlyMap<string, string>): string | undefined {
  if (node === undefined) return undefined;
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

function constStrings(source: ts.SourceFile): Map<string, string> {
  const constants = new Map<string, string>();
  const walk = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      const value = foldString(node.initializer, constants);
      if (value !== undefined) constants.set(node.name.text, value);
    }
    ts.forEachChild(node, walk);
  };
  walk(source);
  return constants;
}

function isLocal(session: Session, symbol: ts.Symbol): boolean {
  const declarations = symbol.declarations;
  if (declarations === undefined || declarations.length === 0) return false;
  return declarations.some((declaration) => session.fileNames.has(declaration.getSourceFile().fileName));
}

function resolveSymbol(session: Session, symbol: ts.Symbol, seen: Set<ts.Symbol>): Cap | undefined {
  if (seen.has(symbol)) return undefined;
  seen.add(symbol);
  const declaration = symbol.valueDeclaration ?? symbol.declarations?.[0];
  if (declaration === undefined) return capabilityByName(symbol.getName());
  if (ts.isImportSpecifier(declaration)) {
    const specifier = moduleSpecifierText(declaration);
    if (specifier === undefined) return undefined;
    const exportName = declaration.propertyName?.text ?? declaration.name.text;
    return capFromImport(specifier, exportName, session.allowed, session.prefixes);
  }
  if (ts.isNamespaceImport(declaration) || ts.isImportClause(declaration)) {
    const specifier = moduleSpecifierText(declaration);
    if (specifier === undefined) return undefined;
    return capFromImport(specifier, "*", session.allowed, session.prefixes);
  }
  if (ts.isImportEqualsDeclaration(declaration)) {
    return { kind: "require", name: "require" };
  }
  if (ts.isVariableDeclaration(declaration)) {
    if (declaration.initializer === undefined) return undefined;
    return resolveExpression(session, declaration.initializer, seen);
  }
  if (ts.isBindingElement(declaration)) {
    const property = bindingProperty(declaration);
    const initializer = bindingInitializer(declaration);
    if (property === undefined || initializer === undefined) return undefined;
    return propertyCap(resolveExpression(session, initializer, seen), property);
  }
  return undefined;
}

function resolveExpression(session: Session, expression: ts.Expression, seen: Set<ts.Symbol>): Cap | undefined {
  const node = unwrap(expression);
  if (ts.isIdentifier(node)) {
    const symbol = session.checker.getSymbolAtLocation(node);
    if (symbol !== undefined && isLocal(session, symbol)) {
      const resolved = resolveSymbol(session, symbol, seen);
      if (resolved !== undefined) return resolved;
      const declaration = symbol.valueDeclaration ?? symbol.declarations?.[0];
      if (declaration !== undefined && ts.isVariableDeclaration(declaration)) return undefined;
    }
    return capabilityByName(node.text);
  }
  if (ts.isPropertyAccessExpression(node)) {
    return propertyCap(resolveExpression(session, node.expression, seen), node.name.text);
  }
  if (ts.isElementAccessExpression(node)) {
    const key = foldString(node.argumentExpression, session.constants);
    if (key === undefined) return undefined;
    return propertyCap(resolveExpression(session, node.expression, seen), key);
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.CommaToken) {
    return resolveExpression(session, node.right, seen);
  }
  if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
    if (node.expression === undefined) return undefined;
    const callee = resolveExpression(session, node.expression, seen);
    if (callee?.kind === "require" && callee.name === "createRequire") return { kind: "require", name: "require" };
    return callee;
  }
  return undefined;
}

function add(session: Session, rule: StructuralRule, name: string): void {
  if (session.disabled.has(rule)) return;
  session.found.set(`${rule}\u0000${name}`, { rule, name });
}

function addCap(session: Session, cap: Cap | undefined): void {
  if (cap === undefined) return;
  if (cap.kind === "io" && builtinPermits(session.builtins, session.imported, cap.name)) return;
  if (cap.kind === "timer") add(session, "timers", cap.name);
  else if (cap.kind === "require") add(session, "require", cap.name);
  else add(session, "io", cap.name);
}

function noteSpecifier(session: Session, specifierNode: ts.Expression | undefined, dynamic: boolean): void {
  if (specifierNode === undefined || !ts.isStringLiteral(specifierNode)) {
    if (dynamic) add(session, "dynamic-import", "a computed import()");
    else add(session, "require", "a computed require()");
    return;
  }
  if (!specifierAllowed(session.fileRel, specifierNode.text, session.allowed, session.prefixes, session.stackFor)) {
    add(session, "import-boundary", specifierNode.text);
  }
}

function noteNamedImports(session: Session, specifier: string, clause: ts.ImportClause | undefined): void {
  if (clause === undefined) return;
  if (clause.name !== undefined) addCap(session, capFromImport(specifier, "default", session.allowed, session.prefixes));
  const bindings = clause.namedBindings;
  if (bindings === undefined) return;
  if (ts.isNamespaceImport(bindings)) {
    addCap(session, capFromImport(specifier, "*", session.allowed, session.prefixes));
    return;
  }
  for (const element of bindings.elements) {
    const exportName = element.propertyName?.text ?? element.name.text;
    addCap(session, capFromImport(specifier, exportName, session.allowed, session.prefixes));
  }
}

function visit(session: Session, node: ts.Node): void {
  if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier !== undefined) {
    if (!ts.isStringLiteral(node.moduleSpecifier)) add(session, "dynamic-import", "a computed import()");
    else if (!specifierAllowed(session.fileRel, node.moduleSpecifier.text, session.allowed, session.prefixes, session.stackFor)) {
      add(session, "import-boundary", node.moduleSpecifier.text);
    }
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      noteNamedImports(session, node.moduleSpecifier.text, node.importClause);
    }
  }

  if (ts.isImportEqualsDeclaration(node)) {
    add(session, "require", "require");
    if (ts.isExternalModuleReference(node.moduleReference)) noteSpecifier(session, node.moduleReference.expression, false);
  }

  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
    add(session, "dynamic-import", "a dynamic import()");
    const argument = node.arguments[0];
    if (node.arguments.length !== 1 || argument === undefined || !ts.isStringLiteral(argument)) {
      add(session, "dynamic-import", "a computed import()");
    } else if (!specifierAllowed(session.fileRel, argument.text, session.allowed, session.prefixes, session.stackFor)) {
      add(session, "import-boundary", argument.text);
    }
  }

  if (ts.isCallExpression(node) && node.expression !== undefined) {
    const callee = unwrap(node.expression);
    const cap = resolveExpression(session, callee, new Set());
    if (cap?.kind === "require") {
      add(session, "require", "require");
      if (cap.name !== "require") add(session, "require", cap.name);
      const argument = node.arguments[0];
      if (node.arguments.length !== 1 || argument === undefined || !ts.isStringLiteral(argument)) {
        add(session, "require", "a computed require()");
      } else if (!specifierAllowed(session.fileRel, argument.text, session.allowed, session.prefixes, session.stackFor)) {
        add(session, "import-boundary", argument.text);
      }
    }
    if (cap?.name === "Function") add(session, "io", "Function(");
  }

  if (ts.isNewExpression(node) && node.expression !== undefined) {
    const cap = resolveExpression(session, node.expression, new Set());
    if (cap?.name === "Function") add(session, "io", "Function(");
  }

  if (ts.isPropertyAccessExpression(node) && node.name.text === "resolve" && isImportMeta(node.expression)) {
    add(session, "meta-resolve", "import.meta.resolve");
  }

  if (ts.isElementAccessExpression(node)) {
    const key = foldString(node.argumentExpression, session.constants);
    if (key !== undefined && ESCAPE_METHODS.has(key)) add(session, "io", key);
    if (key !== undefined && TIMER_NAMES.has(key)) add(session, "timers", key);
    if (isImportMeta(node.expression)) {
      if (key === "resolve") add(session, "meta-resolve", "import.meta.resolve");
      else add(session, "meta-resolve", "meta[");
    }
    if (key === undefined && !isNumericKey(node.argumentExpression)) {
      add(session, "unresolved-element", "a computed element access");
    }
  }

  if (ts.isIdentifier(node) && !isTypePosition(node) && !isSkippedIdentifier(node)) {
    if (!identifierMemberPermitted(session, node)) addCap(session, resolveExpression(session, node, new Set()));
  } else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    const prop = ts.isPropertyAccessExpression(node)
      ? node.name.text
      : foldString(node.argumentExpression, session.constants);
    if (prop !== undefined && prop !== "constructor") {
      addCap(session, propertyCap(resolveExpression(session, node.expression, new Set()), prop));
    }
  }

  ts.forEachChild(node, (child) => visit(session, child));
}

function analyzeParsed(session: Session, source: ts.SourceFile): void {
  visit(session, source);
}

function importedSpecifiers(source: ts.SourceFile): Set<string> {
  const found = new Set<string>();
  const walk = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      found.add(node.moduleSpecifier.text);
    }
    ts.forEachChild(node, walk);
  };
  walk(source);
  return found;
}

function identifierMemberPermitted(session: Session, node: ts.Identifier): boolean {
  const parent = node.parent;
  if (parent === undefined) return false;
  let member: string | undefined;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === node) member = parent.name.text;
  else if (ts.isElementAccessExpression(parent) && parent.expression === node) {
    member = foldString(parent.argumentExpression, session.constants);
  }
  if (member === undefined) return false;
  return builtinPermits(session.builtins, session.imported, `${node.text}.${member}`);
}

export function analyzeTeamFiles(
  files: readonly TeamFile[],
  allowed: readonly string[],
  disabled: readonly string[] = [],
  stackFor: StackLookup = () => "plain",
): Map<string, readonly string[]> {
  const texts = new Map(files.map((file) => [file.fileRel, file.text]));
  const options: ts.CompilerOptions = {
    allowJs: true,
    checkJs: false,
    noEmit: true,
    noLib: true,
    noResolve: true,
    strict: false,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
  };
  const host = ts.createCompilerHost(options);
  const cache = new Map<string, ts.SourceFile>();
  host.getSourceFile = (fileName, languageVersion) => {
    const cached = cache.get(fileName);
    if (cached !== undefined) return cached;
    const text = texts.get(fileName);
    if (text === undefined) return undefined;
    const source = ts.createSourceFile(fileName, text, languageVersion, true, scriptKind(fileName));
    cache.set(fileName, source);
    return source;
  };
  host.fileExists = (fileName) => texts.has(fileName);
  host.readFile = (fileName) => texts.get(fileName);
  host.writeFile = () => undefined;
  const program = ts.createProgram([...texts.keys()], options, host);
  const checker = program.getTypeChecker();
  const fileNames = new Set(texts.keys());
  const disabledSet = new Set(disabled);
  const out = new Map<string, readonly string[]>();
  const constructorHits = constructorHitNames(files);

  for (const file of files) {
    const found = new Map<string, Finding>();
    const extension = extensionOf(file.fileRel);
    const context = rulesForTeamFile(file.fileRel, stackFor(file.fileRel));
    const kind = teamFileClass(file.fileRel, stackFor(file.fileRel));
    if (kind === "data" || kind === "asset") {
      out.set(file.fileRel, []);
      continue;
    }
    const source = program.getSourceFile(file.fileRel);
    const session: Session = {
      checker,
      fileNames,
      allowed: [...allowed, ...context.rules.importExact],
      prefixes: context.rules.importPrefixes,
      builtins: builtinsForFile(context.rules, context.relative),
      imported: source === undefined ? new Set() : importedSpecifiers(source),
      disabled: disabledSet,
      fileRel: file.fileRel,
      found,
      constants: source === undefined ? new Map() : constStrings(source),
      stackFor,
    };
    for (const name of constructorHits.get(file.fileRel) ?? []) add(session, "constructor", name);
    if (kind === "reject") {
      add(session, "source-extension", extension === "" ? "an extensionless file" : `a ${extension} file`);
    }
    if (parsedExtensions.has(extension) && source !== undefined) analyzeParsed(session, source);
    out.set(
      file.fileRel,
      [...found.values()].map((finding) => finding.name),
    );
  }
  return out;
}

export function teamSourceFindings(
  text: string,
  fileRel: string,
  allowed: readonly string[],
  disabled: readonly string[] = [],
  stackFor: StackLookup = () => "plain",
): string[] {
  return [...(analyzeTeamFiles([{ fileRel, text }], allowed, disabled, stackFor).get(fileRel) ?? [])];
}

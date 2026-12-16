import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";

import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";

const areas = ["apis", "screens", "config/teams"];
const extensions = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"]);

function isIdent(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    ch === "_" ||
    ch === "$"
  );
}

function hasToken(text: string, token: string): boolean {
  let from = 0;
  while (from < text.length) {
    const at = text.indexOf(token, from);
    if (at < 0) return false;
    if (!isIdent(text[at - 1]) && !isIdent(text[at + token.length])) return true;
    from = at + token.length;
  }
  return false;
}

function hasCall(text: string, token: string): boolean {
  let from = 0;
  while (from < text.length) {
    const at = text.indexOf(token, from);
    if (at < 0) return false;
    if (!isIdent(text[at - 1])) {
      let i = at + token.length;
      while (text[i] === " " || text[i] === "\n" || text[i] === "\t") i += 1;
      if (text[i] === "(") return true;
    }
    from = at + token.length;
  }
  return false;
}

function hasMetaAccess(text: string): boolean {
  let from = 0;
  while (from < text.length) {
    const at = text.indexOf("meta", from);
    if (at < 0) return false;
    let i = at + "meta".length;
    while (text[i] === " " || text[i] === "\n" || text[i] === "\t") i += 1;
    if (text.startsWith(".resolve", i) || text[i] === "[") return true;
    from = at + "meta".length;
  }
  return false;
}

function bannedNames(text: string): string[] {
  const names: string[] = [];
  if (text.includes("getBuiltinModule")) names.push("getBuiltinModule");
  if (text.includes("createRequire")) names.push("createRequire");
  if (hasToken(text, "eval")) names.push("eval");
  if (hasCall(text, "Function")) names.push("Function(");
  if (hasMetaAccess(text)) names.push(text.includes("meta.resolve") ? "import.meta.resolve" : "meta[");
  return names;
}

function readBalanced(text: string, openIndex: number): string | null {
  let depth = 0;
  let quote: string | null = null;
  let escaped = false;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === undefined) return null;
    if (quote !== null) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return text.slice(openIndex + 1, i);
    }
  }
  return null;
}

function plainStringImport(argument: string): boolean {
  const text = argument.trim();
  const quote = text[0];
  if ((quote !== '"' && quote !== "'") || text.length < 2) return false;
  let escaped = false;
  for (let i = 1; i < text.length; i += 1) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === quote) return i === text.length - 1;
  }
  return false;
}

function hasComputedImport(text: string): boolean {
  let from = 0;
  while (from < text.length) {
    const at = text.indexOf("import", from);
    if (at < 0) return false;
    if (!isIdent(text[at - 1])) {
      let i = at + "import".length;
      while (text[i] === " " || text[i] === "\n" || text[i] === "\t") i += 1;
      if (text[i] === "(") {
        const argument = readBalanced(text, i);
        if (argument === null || !plainStringImport(argument)) return true;
      }
    }
    from = at + "import".length;
  }
  return false;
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
  return `Fix: ${display} uses ${name}. That can load another team's internal file without a static import. Use the public entry point (apis/<team>/src/index.ts or screens/<team>/src/index.ts).`;
}

export function dynamicBypassProblems(root: string): string[] {
  const files: string[] = [];
  for (const area of areas) walk(join(root, area), root, files);
  const problems: string[] = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const display = relative(root, file);
    for (const name of bannedNames(text)) problems.push(fix(display, name));
    if (hasComputedImport(text)) problems.push(fix(display, "a computed import()"));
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

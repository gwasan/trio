/**
 * Mermaid's state-diagram parser (package mermaid, MIT). The grammar result
 * is the relation list. StateDB.extract is not called, so this does not need
 * a DOM. Transitions come from that result, not from an arrow search.
 */
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export type StateDiagram =
  | { ok: true; edges: { from: string; to: string }[]; dividerLines: number[] }
  | { ok: false; line: number | undefined };

type ParserYy = {
  setRootDoc: (doc: unknown) => void;
  trimColon: (value: string) => string;
  getDividerId: () => string;
  setDirection: (direction: string) => void;
  setAccTitle: (title: string) => void;
  setAccDescription: (description: string) => void;
};

type StateLexer = {
  setInput: (input: string, shared: Record<string, unknown>) => void;
  lex: () => number | false;
  yylloc?: { first_line?: number };
};

type StateParser = {
  parser: {
    yy: ParserYy;
    parse: (text: string) => unknown;
    symbols_?: Record<string, number>;
  };
  lexer: StateLexer;
};

const parser = await loadParser();
const concurrentToken = parser.parser.symbols_?.CONCURRENT;
if (typeof concurrentToken !== "number") throw new Error("Fix: mermaid's state parser has no concurrent separator token.");
const concurrent: number = concurrentToken;

export function parseStateDiagram(source: string): StateDiagram {
  if (!/^\s*stateDiagram(?:-v2)?\b/.test(source)) return { ok: false, line: undefined };
  let doc: unknown;
  parser.parser.yy = {
    setRootDoc(next) {
      doc = next;
    },
    trimColon(value) {
      const text = String(value);
      return text.startsWith(":") ? text.slice(1).trim() : text.trim();
    },
    getDividerId() {
      return "divider";
    },
    setDirection() {},
    setAccTitle() {},
    setAccDescription() {},
  };
  const text = source.endsWith("\n") ? source : `${source}\n`;
  try {
    parser.parser.parse(text);
  } catch (error) {
    return { ok: false, line: lineOf(error) };
  }
  const edges: { from: string; to: string }[] = [];
  const dividers = { count: 0 };
  collect(doc, edges, dividers);
  return { ok: true, edges, dividerLines: dividers.count === 0 ? [] : dividerLines(text, concurrent) };
}

async function loadParser(): Promise<StateParser> {
  const root = dirname(fileURLToPath(import.meta.resolve("mermaid/package.json")));
  const chunks = join(root, "dist/chunks/mermaid.core");
  const names = readdirSync(chunks).filter((file) => file.startsWith("stateDiagram-v2-") && file.endsWith(".mjs"));
  const name = names.length === 1 ? names[0] : undefined;
  if (name === undefined) throw new Error("Fix: mermaid's state diagram parser was not found.");
  const loaded = (await import(pathToFileURL(join(chunks, name)).href)) as { diagram?: { parser?: StateParser } };
  const found = loaded.diagram?.parser;
  if (found === undefined) throw new Error("Fix: mermaid's state diagram parser was not found.");
  return found;
}

function dividerLines(source: string, token: number): number[] {
  const lexer = Object.create(parser.lexer) as StateLexer;
  lexer.setInput(source, {});
  const lines: number[] = [];
  for (let step = 0; step < 400; step += 1) {
    const next = lexer.lex();
    if (next === 1 || next === false) break;
    if (next !== token) continue;
    const line = lexer.yylloc?.first_line;
    if (typeof line === "number") lines.push(line);
  }
  return lines;
}

function collect(node: unknown, edges: { from: string; to: string }[], dividers: { count: number }): void {
  if (Array.isArray(node)) {
    for (const item of node) collect(item, edges, dividers);
    return;
  }
  if (!isRecord(node)) return;
  if (node.stmt === "relation" && isRecord(node.state1) && isRecord(node.state2)) {
    const from = node.state1.id;
    const to = node.state2.id;
    if (typeof from === "string" && from !== "" && typeof to === "string" && to !== "") edges.push({ from, to });
  }
  if (node.type === "divider") dividers.count += 1;
  if (node.doc !== undefined) collect(node.doc, edges, dividers);
  if (node.state1 !== undefined) collect(node.state1, edges, dividers);
  if (node.state2 !== undefined) collect(node.state2, edges, dividers);
}

function lineOf(error: unknown): number | undefined {
  if (!isRecord(error) || !isRecord(error.hash) || !isRecord(error.hash.loc)) return undefined;
  const line = error.hash.loc.first_line;
  return typeof line === "number" && line > 0 ? line : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

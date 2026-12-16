import { isMap, isScalar, LineCounter, parseDocument } from "yaml";

export class ConfigBoundaryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigBoundaryError";
  }
}

export function formatConfigError(error: {
  file: string;
  path: string;
  line: number;
  column: number;
  rule: string;
}): string {
  return `Fix: ${error.file}:${error.line}:${error.column} ${error.path}: ${error.rule}`;
}

export function renderConfigFailure(error: unknown): string {
  if (error instanceof ConfigBoundaryError) return error.message;
  return "Fix: the configuration could not be read.";
}

export interface ConfigMap {
  items: readonly ConfigPair[];
}

interface ConfigPair {
  key: { value: unknown; range?: readonly number[] | null } | null;
  value: unknown;
}

export type ParsedConfig = {
  errors: string[];
  node: ConfigMap | null;
  value: unknown;
};

export function asConfigMap(value: unknown): ConfigMap | null {
  return isMap(value) ? (value as ConfigMap) : null;
}

export function positionAt(text: string, offset: number): { line: number; column: number } {
  const slice = text.slice(0, Math.min(Math.max(offset, 0), text.length));
  let line = 1;
  let column = 1;
  for (const char of slice) {
    if (char === "\n") {
      line += 1;
      column = 1;
    } else if (char !== "\r") {
      column += 1;
    }
  }
  return { line, column };
}

function yamlFailure(error: unknown): { rule: string; offset: number } | undefined {
  if (typeof error !== "object" || error === null || !("code" in error) || !("pos" in error)) return undefined;
  const code = error.code;
  const pos = error.pos;
  if (typeof code !== "string" || !Array.isArray(pos) || typeof pos[0] !== "number") return undefined;
  return { rule: code === "DUPLICATE_KEY" ? "map keys must be unique" : "YAML is not valid", offset: pos[0] };
}

export function parseConfigText(file: string, text: string): ParsedConfig {
  const lineCounter = new LineCounter();
  let document;
  try {
    document = parseDocument(text, { prettyErrors: false, lineCounter, uniqueKeys: true });
  } catch (error) {
    const failure = yamlFailure(error);
    const pos = failure === undefined ? { line: 1, column: 1 } : positionAt(text, failure.offset);
    return {
      errors: [
        formatConfigError({
          file,
          path: "$",
          line: pos.line,
          column: pos.column,
          rule: failure?.rule ?? "YAML is not valid",
        }),
      ],
      node: null,
      value: undefined,
    };
  }
  const errors: string[] = [];
  for (const error of document.errors) {
    const failure = yamlFailure(error);
    const counted = lineCounter.linePos(error.pos[0]);
    const pos = counted.line > 0 ? { line: counted.line, column: counted.col } : positionAt(text, error.pos[0]);
    errors.push(
      formatConfigError({
        file,
        path: "$",
        line: pos.line,
        column: pos.column,
        rule: failure?.rule ?? "YAML is not valid",
      }),
    );
  }
  if (errors.length > 0 || !isMap(document.contents)) {
    if (errors.length === 0) {
      errors.push(formatConfigError({ file, path: "$", line: 1, column: 1, rule: "must be a mapping" }));
    }
    return { errors, node: null, value: undefined };
  }
  return { errors: [], node: asConfigMap(document.contents), value: document.toJS() };
}

export function unknownKeyErrors(
  file: string,
  text: string,
  node: ConfigMap | null,
  allowed: ReadonlySet<string>,
  parent: string,
  rule: string,
): string[] {
  if (node === null) return [];
  const errors: string[] = [];
  let index = 0;
  for (const pair of node.items) {
    if (!isScalar(pair.key)) continue;
    const key = pair.key.value;
    if (typeof key !== "string" || allowed.has(key)) continue;
    index += 1;
    const offset = pair.key.range?.[0] ?? 0;
    const pos = positionAt(text, offset);
    errors.push(
      formatConfigError({
        file,
        path: `unknown key #${index} under ${parent}`,
        line: pos.line,
        column: pos.column,
        rule,
      }),
    );
  }
  return errors;
}

export function mapChild(node: ConfigMap | null, key: string): ConfigMap | null {
  if (node === null) return null;
  for (const pair of node.items) {
    if (isScalar(pair.key) && pair.key.value === key) {
      const child = asConfigMap(pair.value);
      if (child !== null) return child;
    }
  }
  return null;
}

export function keyPosition(text: string, node: ConfigMap | null, key: string): { line: number; column: number } {
  if (node !== null) {
    for (const pair of node.items) {
      if (isScalar(pair.key) && pair.key.value === key) return positionAt(text, pair.key.range?.[0] ?? 0);
    }
  }
  return { line: 1, column: 1 };
}

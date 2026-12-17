/**
 * Data values shown to the user. Expected values come from the fixture
 * answer for the same request. A value the model invented is not correct.
 * Component ids are not named here; data is recognised by its properties.
 */
import { parseStateDiagram } from "./state-diagram.ts";

const mermaidWord = new Set(["stateDiagram-v2", "stateDiagram", "state", "direction", "LR", "TB", "note", "left", "right", "of", "as", "end"]);

export function contentAgrees(shown: unknown, expected: unknown): boolean {
  return sameFacts(dataFacts(shown), dataFacts(expected));
}

export function dataFacts(messages: unknown): string[] {
  const facts: string[] = [];
  for (const component of componentsOf(messages)) {
    if (Array.isArray(component.rows)) {
      for (const row of component.rows) {
        if (!isRecord(row) || !Array.isArray(row.cells)) continue;
        const cells = row.cells.filter((cell): cell is string => typeof cell === "string").map((cell) => fold(cell)).sort();
        if (cells.length > 0) facts.push(`cells:${cells.join("\u001f")}`);
      }
    }
    if (Array.isArray(component.groups)) {
      for (const group of component.groups) {
        if (!isRecord(group) || typeof group.name !== "string" || !Array.isArray(group.items)) continue;
        const name = fold(group.name);
        for (const item of group.items) {
          if (!isRecord(item)) continue;
          const id = typeof item.id === "string" ? fold(item.id) : "";
          const label = typeof item.label === "string" ? fold(item.label) : "";
          facts.push(`member:${name}:${id}:${label}`);
        }
      }
    }
    if (Array.isArray(component.states)) {
      for (const state of component.states) {
        if (typeof state === "string") facts.push(`node:${fold(state)}`);
      }
    }
    if (typeof component.diagram === "string") {
      const parsed = parseStateDiagram(component.diagram);
      if (parsed.ok) {
        for (const edge of parsed.edges) facts.push(`edge:${fold(edge.from)}-->${fold(edge.to)}`);
        for (const line of parsed.dividerLines) facts.push(`separator:${line}`);
      }
    }
    if (Array.isArray(component.labels) && Array.isArray(component.values)) {
      const count = Math.min(component.labels.length, component.values.length);
      for (let index = 0; index < count; index += 1) {
        const label = component.labels[index];
        const value = component.values[index];
        if (typeof label !== "string") continue;
        facts.push(`point:${fold(label)}:${numberFact(value)}`);
      }
    }
    if (isCount(component)) facts.push(`stat:${numberFact(component.value)}`);
  }
  return facts.sort();
}

export function ungroundedValues(components: readonly unknown[], question: string, tools: readonly unknown[]): string[] {
  const data = components.filter(isDataRecord);
  if (data.length === 0) return [];
  if (tools.length === 0) {
    const sample = firstValue(data);
    return [sample === undefined ? "Call a data tool before render." : `Call a data tool before render. '${shown(sample)}' is not grounded.`];
  }
  const corpus = corpusOf(question, tools);
  const edges = toolEdges(tools);
  const problems: string[] = [];
  for (const value of dataValues(data)) {
    if (!corpus.has(fold(value)) && !corpus.has(numberFact(value))) problems.push(`invented value '${shown(value)}'`);
  }
  for (const edge of data.flatMap((component) => (typeof component.diagram === "string" ? diagramEdges(component.diagram) : []))) {
    if (!edges.has(edge)) problems.push(`invented value '${shown(edge.replaceAll("-->", " to "))}'`);
  }
  return [...new Set(problems)].slice(0, 6);
}

export function attachKnownIds(input: Record<string, unknown>, tools: readonly unknown[]): Record<string, unknown> {
  if (!Array.isArray(input.components)) return input;
  const rows = toolRows(tools);
  return {
    ...input,
    components: input.components.map((component) => (isRecord(component) ? resolveComponent(component, rows) : component)),
  };
}

function resolveComponent(component: Record<string, unknown>, rows: readonly ToolRow[]): Record<string, unknown> {
  if (!Array.isArray(component.groups)) return component;
  return {
    ...component,
    groups: component.groups.map((group) => {
      if (!isRecord(group) || !Array.isArray(group.items)) return group;
      return { ...group, items: group.items.map((item) => resolveItem(item, rows)) };
    }),
  };
}

function resolveItem(item: unknown, rows: readonly ToolRow[]): unknown {
  if (typeof item === "string") {
    const row = uniqueRow(rows, item);
    return row === undefined ? item : { id: row.id, label: row.values.summary ?? item };
  }
  if (isRecord(item) && typeof item.label === "string" && typeof item.id !== "string") {
    const row = uniqueRow(rows, item.label);
    return row === undefined ? item : { ...item, id: row.id };
  }
  return item;
}

type ToolRow = { readonly id: string; readonly values: Readonly<Record<string, string>> };

function uniqueRow(rows: readonly ToolRow[], text: string): ToolRow | undefined {
  const matches = rows.filter((row) => row.id === text || Object.values(row.values).includes(text));
  return matches.length === 1 ? matches[0] : undefined;
}

function toolRows(tools: readonly unknown[]): ToolRow[] {
  const rows: ToolRow[] = [];
  for (const tool of tools) {
    if (!isRecord(tool) || !Array.isArray(tool.rows)) continue;
    for (const row of tool.rows) {
      if (!isRecord(row) || typeof row.id !== "string" || !isRecord(row.values)) continue;
      const values: Record<string, string> = {};
      for (const [key, value] of Object.entries(row.values)) {
        if (typeof value === "string") values[key] = value;
      }
      rows.push({ id: row.id, values });
    }
  }
  return rows;
}

function corpusOf(question: string, tools: readonly unknown[]): Set<string> {
  const known = new Set<string>();
  for (const word of question.split(/[^A-Za-z0-9._-]+/)) {
    if (word.length >= 2) known.add(fold(word));
  }
  for (const tool of tools) absorb(tool, known);
  return known;
}

function absorb(value: unknown, known: Set<string>): void {
  if (typeof value === "string") {
    known.add(fold(value));
    return;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    known.add(String(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) absorb(item, known);
    return;
  }
  if (!isRecord(value)) return;
  if (Array.isArray(value.rows)) {
    const rows = value.rows.filter(isRecord);
    known.add(String(rows.length));
    const tallies = new Map<string, number>();
    for (const row of rows) {
      if (!isRecord(row.values)) continue;
      for (const cell of Object.values(row.values)) {
        if (typeof cell !== "string") continue;
        tallies.set(cell, (tallies.get(cell) ?? 0) + 1);
      }
    }
    for (const count of tallies.values()) known.add(String(count));
  }
  for (const child of Object.values(value)) absorb(child, known);
}

function dataValues(components: readonly Record<string, unknown>[]): string[] {
  const values: string[] = [];
  for (const component of components) {
    if (Array.isArray(component.rows)) {
      for (const row of component.rows) {
        if (!isRecord(row) || !Array.isArray(row.cells)) continue;
        for (const cell of row.cells) if (typeof cell === "string") values.push(cell);
      }
    }
    if (Array.isArray(component.states)) {
      for (const state of component.states) if (typeof state === "string") values.push(state);
    }
    if (typeof component.diagram === "string") values.push(...quotedNamesOf(component.diagram));
    if (Array.isArray(component.values)) {
      for (const value of component.values) values.push(numberFact(value));
    }
    if (isCount(component)) values.push(numberFact(component.value));
  }
  return values.filter((value) => value !== "");
}

function diagramEdges(diagram: string): string[] {
  const parsed = parseStateDiagram(diagram);
  if (!parsed.ok) return [];
  return parsed.edges.map((edge) => `${fold(edge.from)}-->${fold(edge.to)}`);
}

function toolEdges(tools: readonly unknown[]): Set<string> {
  const edges = new Set<string>();
  for (const tool of tools) collectEdges(tool, edges);
  return edges;
}

function collectEdges(value: unknown, edges: Set<string>): void {
  if (typeof value === "string") {
    for (const edge of diagramEdges(value)) edges.add(edge);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectEdges(item, edges);
    return;
  }
  if (!isRecord(value)) return;
  const from = typeof value.from === "string" ? value.from : isRecord(value.values) && typeof value.values.from === "string" ? value.values.from : "";
  const to = typeof value.to === "string" ? value.to : isRecord(value.values) && typeof value.values.to === "string" ? value.values.to : "";
  if (from !== "" && to !== "") edges.add(`${fold(from)}-->${fold(to)}`);
  for (const child of Object.values(value)) collectEdges(child, edges);
}

function firstValue(components: readonly Record<string, unknown>[]): string | undefined {
  return dataValues(components).find((value) => value !== "");
}

function isDataRecord(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && isData(value);
}

function isData(component: Record<string, unknown>): boolean {
  if (Array.isArray(component.rows) || Array.isArray(component.groups) || Array.isArray(component.states)) return true;
  if (Array.isArray(component.labels) && Array.isArray(component.values)) return true;
  return isCount(component);
}

function isCount(component: Record<string, unknown>): boolean {
  return (
    typeof component.label === "string" &&
    (typeof component.value === "string" || typeof component.value === "number") &&
    component.text === undefined &&
    component.children === undefined &&
    !Array.isArray(component.rows)
  );
}

function quotedNamesOf(diagram: string): string[] {
  return [...diagram.matchAll(/"([^"<>]+)"/g)]
    .map((match) => match[1] ?? "")
    .filter((name) => name !== "" && !mermaidWord.has(name));
}

function componentsOf(messages: unknown): Record<string, unknown>[] {
  if (!Array.isArray(messages)) return [];
  const found: Record<string, unknown>[] = [];
  for (const message of messages) {
    if (!isRecord(message) || !isRecord(message.updateComponents)) continue;
    const components = message.updateComponents.components;
    if (!Array.isArray(components)) continue;
    for (const component of components) if (isRecord(component)) found.push(component);
  }
  return found;
}

function sameFacts(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

function numberFact(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    const number = Number(trimmed);
    return Number.isFinite(number) ? String(number) : trimmed;
  }
  return trimmed;
}

function fold(value: string): string {
  return value.trim().toLowerCase();
}

function shown(value: string): string {
  return /^[A-Za-z0-9 .,'’:_/-]{1,80}$/.test(value) ? value : "that value";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

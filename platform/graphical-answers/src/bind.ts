import { normaliseRequest, type CatalogComponent, type ComponentCatalog } from "./catalog.ts";
import { plain } from "./text.ts";
import type { ToolResult } from "./tools.ts";

export type BindContext = {
  readonly catalog: ComponentCatalog;
  readonly result: ToolResult;
  readonly text: string;
};

export function bindComponent(component: CatalogComponent, context: BindContext): Record<string, unknown> | undefined {
  const props: Record<string, unknown> = { id: "root", component: component.id };
  const series = context.result.rows.length >= 0 ? seriesOf(component.bind.series, context) : undefined;
  for (const [key, spec] of Object.entries(component.bind)) {
    if (key === "series") continue;
    const value = apply(spec, context);
    if (value === undefined) return undefined;
    props[key] = value;
  }
  if (series !== undefined) {
    props.labels = series.labels;
    props.values = series.values;
  }
  const rowSpec = component.bind.rows;
  if (
    typeof rowSpec === "object" &&
    rowSpec !== null &&
    !Array.isArray(rowSpec) &&
    (rowSpec as { records?: unknown }).records === true &&
    Array.isArray(props.columns)
  ) {
    const keys = props.columns.filter((item): item is string => typeof item === "string");
    if (keys.length > 0) props.rows = recordRows(context.result, keys);
  }
  for (const key of component.required) {
    if (props[key] === undefined) return undefined;
  }
  return props;
}

function apply(spec: unknown, context: BindContext): unknown {
  if (typeof spec !== "object" || spec === null || Array.isArray(spec)) return undefined;
  const record = spec as Record<string, unknown>;
  if ("literal" in record) return record.literal;
  if (record.from === "title") return context.result.title;
  if (record.from === "tool") return context.result.tool;
  if (record.from === "diagram") return context.result.diagram;
  if (record.from === "states") return context.result.states === undefined ? undefined : [...context.result.states];
  if (typeof record.keys === "number") return columnKeys(context.result, record.keys);
  if (record.records === true) return recordRows(context.result, columnKeys(context.result, 6));
  if (record.fields === true) return fieldRows(context.result);
  if (record.count === true) return String(context.result.rows.length);
  if (typeof record.by === "string" && typeof record.label === "string") return groups(context, record.by, record.label);
  if (Array.isArray(record.enum_cue) && typeof record.default === "string") {
    return enumCue(context.text, record.enum_cue, record.default);
  }
  return undefined;
}

function seriesOf(spec: unknown, context: BindContext): { labels: string[]; values: number[] } | undefined {
  if (typeof spec !== "object" || spec === null || Array.isArray(spec)) return undefined;
  const by = (spec as { by?: unknown }).by;
  if (typeof by !== "string") return undefined;
  const labels = groupNames(context, by);
  return {
    labels,
    values: labels.map((label) => context.result.rows.filter((row) => row.values[by] === label).length),
  };
}

function groups(context: BindContext, by: string, label: string): { name: string; items: { id: string; label: string }[] }[] {
  const names = groupNames(context, by);
  return names.map((name) => ({
    name,
    items: context.result.rows
      .filter((row) => (row.values[by] ?? names[0]) === name)
      .map((row) => ({ id: row.id, label: plain(row.values[label] ?? row.id, row.id) })),
  }));
}

function groupNames(context: BindContext, by: string): string[] {
  const ordered = by === context.catalog.size.field ? [context.catalog.size.big, context.catalog.size.small] : [];
  for (const row of context.result.rows) {
    const value = row.values[by];
    if (value !== undefined && !ordered.includes(value)) ordered.push(value);
  }
  return ordered.length > 0 ? ordered : ["all"];
}

function columnKeys(result: ToolResult, limit: number): string[] {
  const first = result.rows[0];
  const keys = first === undefined ? ["id"] : Object.keys(first.values);
  const sliced = keys.slice(0, limit);
  return sliced.length > 0 ? sliced : ["id"];
}

function recordRows(result: ToolResult, keys: readonly string[]): { id: string; cells: string[] }[] {
  return result.rows.slice(0, 40).map((row) => ({
    id: row.id,
    cells: keys.map((key) => plain(row.values[key] ?? "-", row.id)),
  }));
}

function fieldRows(result: ToolResult): { id: string; cells: string[] }[] {
  const row = result.rows[0];
  if (row === undefined) return [];
  return Object.entries(row.values)
    .filter(([key]) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(key))
    .map(([key, value]) => ({ id: key, cells: [key, plain(value, key)] }));
}

function enumCue(text: string, words: readonly unknown[], fallback: string): string {
  const haystack = normaliseRequest(text);
  for (const word of words) {
    if (typeof word === "string" && haystack.includes(word.toLowerCase())) return word;
  }
  return fallback;
}

import { readFileSync } from "node:fs";

import { parse } from "yaml";

export type SizeRule = {
  readonly field: string;
  readonly big: string;
  readonly small: string;
  readonly threshold: number;
};

export type CatalogComponent = {
  readonly id: string;
  readonly kind: "basic" | "trio";
  readonly description: string;
  readonly useWhen: string;
  readonly cues: readonly string[];
  readonly required: readonly string[];
  readonly properties: Readonly<Record<string, unknown>>;
  readonly bind: Readonly<Record<string, unknown>>;
  readonly together: readonly string[];
  readonly prompt: string;
  readonly button: string;
  readonly action: string;
};

export type CatalogTool = {
  readonly name: string;
  readonly description: string;
  readonly cues: readonly string[];
  readonly nearest: string;
};

export type CatalogAction = {
  readonly name: string;
  readonly component: string;
  readonly tool: string;
  readonly toolFrom: string;
  readonly whereField: string;
  readonly whereContext: string;
  readonly containsField: string;
  readonly containsContext: string;
  readonly select: string;
  readonly bind: Readonly<Record<string, unknown>>;
};

export type ComponentCatalog = {
  readonly version: number;
  readonly windowDays: number;
  readonly size: SizeRule;
  readonly layout: string;
  readonly mixCues: readonly string[];
  readonly fallbackText: string;
  readonly fallbackComponent: string;
  readonly fallbackTool: string;
  readonly maxDataCalls: number;
  readonly tools: readonly CatalogTool[];
  readonly components: readonly CatalogComponent[];
  readonly actions: readonly CatalogAction[];
};

export function normaliseRequest(text: string): string {
  return text.trim().replaceAll(/\s+/g, " ").toLowerCase();
}

export function loadCatalog(file: string): ComponentCatalog {
  const parsed = parse(readFileSync(file, "utf8")) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Fix: the component catalog is not an object.");
  }
  const record = parsed as Record<string, unknown>;
  const size = sizeRule(record.size_rule);
  const fallback = recordOf(record.fallback, "Fix: the component catalog is missing its fallback.");
  const layout = stringField(record.layout, "Fix: the component catalog is missing its layout.");
  const components = arrayOf(record.components, readComponent);
  const tools = arrayOf(record.tools, readTool);
  const actions = arrayOf(record.actions, readAction);
  const ids = new Set(components.map((component) => component.id));
  if (!ids.has(layout)) throw new Error("Fix: the layout component is not in the catalog.");
  if (!ids.has(stringField(fallback.component, "Fix: the fallback component is missing."))) {
    throw new Error("Fix: the fallback component is not in the catalog.");
  }
  for (const tool of tools) {
    if (!ids.has(tool.nearest)) throw new Error("Fix: a tool names a component that is not in the catalog.");
  }
  for (const action of actions) {
    if (!ids.has(action.component)) throw new Error("Fix: an action names a component that is not in the catalog.");
  }
  if (record.version !== 1 || typeof record.state_window_days !== "number") {
    throw new Error("Fix: the component catalog is missing its version or window.");
  }
  const maxDataCalls = record.max_data_calls;
  if (typeof maxDataCalls !== "number" || !Number.isInteger(maxDataCalls) || maxDataCalls < 1) {
    throw new Error("Fix: the component catalog is missing its data call budget.");
  }
  return {
    version: 1,
    windowDays: record.state_window_days,
    maxDataCalls,
    size,
    layout,
    mixCues: stringList(record.mix_cues),
    fallbackText: stringField(fallback.text, "Fix: the fallback text is missing."),
    fallbackComponent: stringField(fallback.component, "Fix: the fallback component is missing."),
    fallbackTool: stringField(fallback.tool, "Fix: the fallback tool is missing."),
    tools,
    components,
    actions,
  };
}

export function componentById(catalog: ComponentCatalog, id: string): CatalogComponent | undefined {
  return catalog.components.find((component) => component.id === id);
}

export function toolByName(catalog: ComponentCatalog, name: string): CatalogTool | undefined {
  return catalog.tools.find((tool) => tool.name === name);
}

function sizeRule(value: unknown): SizeRule {
  const rule = recordOf(value, "Fix: the component catalog is missing its size rule.");
  const values = rule.values;
  const threshold = rule.big_when_checks_at_least;
  if (rule.field !== "size" || !Array.isArray(values) || values[0] !== "big" || values[1] !== "small" || typeof threshold !== "number") {
    throw new Error("Fix: the component catalog size rule is not big, small, and a check threshold.");
  }
  return { field: "size", big: "big", small: "small", threshold };
}

function readComponent(value: unknown): CatalogComponent {
  const component = recordOf(value, "Fix: a catalog component is not an object.");
  const id = stringField(component.id, "Fix: a catalog component is missing an id.");
  const kind = component.kind;
  if (kind !== "basic" && kind !== "trio") throw new Error("Fix: a catalog component kind is not basic or trio.");
  const properties = component.properties;
  if (typeof properties !== "object" || properties === null || Array.isArray(properties)) {
    throw new Error("Fix: a catalog component is missing properties.");
  }
  const bind = component.bind;
  return {
    id,
    kind,
    description: typeof component.description === "string" ? component.description : "",
    useWhen: typeof component.use_when === "string" ? component.use_when : "",
    cues: stringList(component.cues),
    required: stringList(component.required),
    properties: properties as Record<string, unknown>,
    bind: typeof bind === "object" && bind !== null && !Array.isArray(bind) ? (bind as Record<string, unknown>) : {},
    together: stringList(component.together),
    prompt: typeof component.prompt === "string" ? component.prompt : "",
    button: typeof component.button === "string" ? component.button : "",
    action: typeof component.action === "string" ? component.action : "",
  };
}

function readTool(value: unknown): CatalogTool {
  const tool = recordOf(value, "Fix: a catalog tool is not an object.");
  return {
    name: stringField(tool.name, "Fix: a catalog tool is missing a name."),
    description: typeof tool.description === "string" ? tool.description : "",
    cues: stringList(tool.cues),
    nearest: stringField(tool.nearest, "Fix: a catalog tool is missing its nearest component."),
  };
}

function readAction(value: unknown): CatalogAction {
  const action = recordOf(value, "Fix: a catalog action is not an object.");
  const where = recordOrEmpty(action.where);
  const contains = recordOrEmpty(action.contains);
  const bind = action.bind;
  return {
    name: stringField(action.name, "Fix: a catalog action is missing a name."),
    component: stringField(action.component, "Fix: a catalog action is missing a component."),
    tool: typeof action.tool === "string" ? action.tool : "",
    toolFrom: typeof action.tool_from === "string" ? action.tool_from : "",
    whereField: typeof where.field === "string" ? where.field : "",
    whereContext: typeof where.context === "string" ? where.context : "",
    containsField: typeof contains.field === "string" ? contains.field : "",
    containsContext: typeof contains.context === "string" ? contains.context : "",
    select: typeof action.select === "string" ? action.select : "",
    bind: typeof bind === "object" && bind !== null && !Array.isArray(bind) ? (bind as Record<string, unknown>) : {},
  };
}

function recordOf(value: unknown, message: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(message);
  return value as Record<string, unknown>;
}

function recordOrEmpty(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function stringField(value: unknown, message: string): string {
  if (typeof value !== "string" || value === "") throw new Error(message);
  return value;
}

function stringList(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error("Fix: a catalog list must be strings.");
  }
  return value as string[];
}

function arrayOf<T>(value: unknown, read: (item: unknown) => T): T[] {
  if (!Array.isArray(value)) throw new Error("Fix: the component catalog is missing a list.");
  return value.map((item) => read(item));
}

import { bindComponent } from "./bind.ts";
import {
  componentById,
  normaliseRequest,
  type CatalogComponent,
  type CatalogTool,
  type ComponentCatalog,
} from "./catalog.ts";
import { surface } from "./messages.ts";
import { isSafeId, plain } from "./text.ts";
import { runTool, type ToolContext, type ToolResult } from "./tools.ts";

export type Turn =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "action"; readonly name: string; readonly context: Readonly<Record<string, string>> };

export type Composed = {
  readonly messages: unknown[];
  readonly fallback: boolean;
};

type Plan = {
  readonly component: CatalogComponent;
  readonly tool: CatalogTool;
  readonly text: string;
};

export function cueScore(cues: readonly string[], text: string): number {
  const haystack = normaliseRequest(text);
  let total = 0;
  for (const cue of cues) {
    const needle = normaliseRequest(cue);
    if (needle !== "" && haystack.includes(needle)) total += needle.split(" ").length;
  }
  return total;
}

export async function composeFixture(catalog: ComponentCatalog, turn: Turn, context: ToolContext): Promise<Composed> {
  if (turn.kind === "action") return composeAction(catalog, turn, context);
  const ranked = plans(catalog, turn.text);
  if (ranked.length >= 2) return composeMany(catalog, context, ranked);
  const only = ranked[0];
  if (only === undefined) {
    if (bestContent(catalog, turn.text) === undefined && bestTool(catalog, turn.text) === undefined) return composeText(catalog);
    return composeNearest(catalog, context, turn.text, bestTool(catalog, turn.text)?.name);
  }
  if (only.component.together.length > 0) return composeTogether(catalog, context, only);
  return composeOne(catalog, context, only);
}

function composeText(catalog: ComponentCatalog): Composed {
  const note = { id: "root", component: textComponent(catalog), text: catalog.fallbackText };
  return { messages: surface([note], "Answer"), fallback: true };
}

export async function composeNearest(
  catalog: ComponentCatalog,
  context: ToolContext,
  text: string,
  toolName: string | undefined,
): Promise<Composed> {
  const tool = catalog.tools.find((item) => item.name === (toolName ?? catalog.fallbackTool)) ?? catalog.tools.find((item) => item.name === catalog.fallbackTool);
  const componentId = tool !== undefined && toolName !== undefined ? tool.nearest : catalog.fallbackComponent;
  const component = componentById(catalog, componentId);
  const layout = componentById(catalog, catalog.layout);
  if (tool === undefined || component === undefined || layout === undefined) {
    throw new Error("Fix: the catalog fallback is incomplete.");
  }
  const result = await runTool(tool.name, context);
  const view = bindComponent(component, { catalog, result, text });
  if (view === undefined) throw new Error("Fix: the nearest component did not bind.");
  view.id = "view";
  const note = { id: "note", component: textComponent(catalog), text: catalog.fallbackText };
  const root = { id: "root", component: layout.id, children: ["note", "view"] };
  return { messages: surface([root, note, view], "Nearest view"), fallback: true };
}

async function composeAction(
  catalog: ComponentCatalog,
  turn: Extract<Turn, { kind: "action" }>,
  context: ToolContext,
): Promise<Composed> {
  const action = catalog.actions.find((item) => item.name === turn.name);
  const component = action === undefined ? undefined : componentById(catalog, action.component);
  if (action === undefined || component === undefined) return composeNearest(catalog, context, "", undefined);
  const named = action.toolFrom === "" ? action.tool : (turn.context[action.toolFrom] ?? action.tool);
  let result: ToolResult;
  if (catalog.tools.some((tool) => tool.name === named)) {
    result = await runTool(named, context);
  } else if (action.select !== "") {
    result = { tool: "", title: "Item", rows: [] };
  } else {
    return composeNearest(catalog, context, "", undefined);
  }
  if (action.whereField !== "") {
    const expected = turn.context[action.whereContext] ?? "";
    if (!isSafeId(expected)) return composeNearest(catalog, context, "", undefined);
    result = { ...result, rows: result.rows.filter((row) => row.values[action.whereField] === expected) };
  }
  if (action.containsField !== "") {
    const needle = plain(turn.context[action.containsContext] ?? "", "").toLowerCase();
    if (needle !== "") {
      result = {
        ...result,
        rows: result.rows.filter((row) => (row.values[action.containsField] ?? "").toLowerCase().includes(needle)),
      };
    }
  }
  if (action.select !== "") {
    const id = turn.context[action.select] ?? "";
    if (!isSafeId(id)) return composeNearest(catalog, context, "", undefined);
    result = await selectRow(catalog, context, result, id);
  }
  const view = bindComponent({ ...component, bind: action.bind }, { catalog, result, text: "" });
  if (view === undefined) return composeNearest(catalog, context, "", undefined);
  const title = typeof view.title === "string" ? view.title : result.title;
  return { messages: surface([view], title), fallback: false };
}

async function selectRow(catalog: ComponentCatalog, context: ToolContext, result: ToolResult, id: string): Promise<ToolResult> {
  const found = result.rows.filter((row) => row.id === id);
  if (found.length > 0) return { ...result, title: id, rows: found };
  for (const tool of catalog.tools) {
    if (tool.name === result.tool) continue;
    const other = await runTool(tool.name, context);
    const match = other.rows.filter((row) => row.id === id);
    if (match.length > 0) return { ...other, title: id, rows: match };
  }
  return { ...result, title: id, rows: [] };
}

async function composeMany(catalog: ComponentCatalog, context: ToolContext, ranked: readonly Plan[]): Promise<Composed> {
  const layout = componentById(catalog, catalog.layout);
  if (layout === undefined) throw new Error("Fix: the layout component is missing.");
  const children: Record<string, unknown>[] = [];
  const ids: string[] = [];
  for (const [index, plan] of ranked.entries()) {
    const view = await bound(catalog, context, plan, `part${index}`);
    if (view === undefined) continue;
    children.push(view);
    ids.push(`part${index}`);
  }
  if (ids.length === 0) return composeNearest(catalog, context, ranked[0]?.text ?? "", undefined);
  if (ids.length === 1) {
    const only = children[0];
    if (only === undefined) return composeNearest(catalog, context, "", undefined);
    only.id = "root";
    return { messages: surface([only], titleOf(only)), fallback: false };
  }
  const root = { id: "root", component: layout.id, children: ids };
  return { messages: surface([root, ...children], "Combined view"), fallback: false };
}

async function composeTogether(catalog: ComponentCatalog, context: ToolContext, plan: Plan): Promise<Composed> {
  const layout = componentById(catalog, catalog.layout);
  const textName = plan.component.together[0];
  const buttonName = plan.component.together[1];
  if (layout === undefined || textName === undefined || buttonName === undefined) {
    return composeOne(catalog, context, plan);
  }
  const prompt = plan.component.prompt === "" ? "Add a detail." : plan.component.prompt;
  const button = plan.component.button === "" ? "Send" : plan.component.button;
  const action = plan.component.action;
  if (action === "") return composeOne(catalog, context, plan);
  const components = [
    { id: "root", component: layout.id, children: ["prompt", "field", "submit"] },
    { id: "prompt", component: textName, text: prompt },
    { id: "field", component: plan.component.id, label: prompt },
    { id: "button-label", component: textName, text: button },
    { id: "submit", component: buttonName, child: "button-label", action: { event: { name: action } } },
  ];
  return { messages: surface(components, prompt), fallback: false };
}

async function composeOne(catalog: ComponentCatalog, context: ToolContext, plan: Plan): Promise<Composed> {
  const view = await bound(catalog, context, plan, "root");
  if (view === undefined) return composeNearest(catalog, context, plan.text, plan.tool.name);
  return { messages: surface([view], titleOf(view)), fallback: false };
}

async function bound(
  catalog: ComponentCatalog,
  context: ToolContext,
  plan: Plan,
  id: string,
): Promise<Record<string, unknown> | undefined> {
  const result = await runTool(plan.tool.name, context);
  const view = bindComponent(plan.component, { catalog, result, text: plan.text });
  if (view === undefined) return undefined;
  view.id = id;
  return view;
}

function plans(catalog: ComponentCatalog, text: string): Plan[] {
  const parts = splitMix(normaliseRequest(text), catalog.mixCues);
  if (parts.length < 2) {
    const component = bestContent(catalog, text);
    const tool = bestTool(catalog, text);
    return component === undefined || tool === undefined ? [] : [{ component, tool, text }];
  }
  const found: Plan[] = [];
  for (const part of parts) {
    const component = bestContent(catalog, part);
    const tool = bestTool(catalog, part);
    if (component === undefined || tool === undefined) continue;
    found.push({ component, tool, text: part });
  }
  return found;
}

function splitMix(text: string, cues: readonly string[]): string[] {
  for (const cue of cues) {
    const needle = normaliseRequest(cue);
    const at = text.indexOf(needle);
    if (needle !== "" && at > 0) return [text.slice(0, at), text.slice(at + needle.length)];
  }
  return [text];
}

function bestContent(catalog: ComponentCatalog, text: string): CatalogComponent | undefined {
  let winner: CatalogComponent | undefined;
  let best = 0;
  for (const component of catalog.components) {
    if (component.kind !== "trio" && component.together.length === 0) continue;
    const score = cueScore(component.cues, text);
    if (score > best) {
      best = score;
      winner = component;
    }
  }
  return winner;
}

function bestTool(catalog: ComponentCatalog, text: string): CatalogTool | undefined {
  let winner: CatalogTool | undefined;
  let best = 0;
  for (const tool of catalog.tools) {
    const score = cueScore(tool.cues, text);
    if (score > best) {
      best = score;
      winner = tool;
    }
  }
  return winner;
}

function textComponent(catalog: ComponentCatalog): string {
  const text = catalog.components.find((component) => component.required.includes("text") && component.kind === "basic");
  if (text === undefined) throw new Error("Fix: the catalog has no text component.");
  return text.id;
}

function titleOf(view: Record<string, unknown>): string {
  if (typeof view.title === "string") return view.title;
  if (typeof view.label === "string") return view.label;
  return "Answer";
}

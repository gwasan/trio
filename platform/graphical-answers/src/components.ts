import { createElement, useEffect, useRef } from "react";
import { z } from "zod";

import { createComponentImplementation, type ReactCatalogComponent } from "@a2ui/react";
import { Catalog } from "@a2ui/web_core/v0_9";

import { CATALOG_ID, MESSAGE_VERSION } from "./protocol.ts";

type ActionSender = (name: string, context: Record<string, string>) => void;

let sender: ActionSender = () => undefined;

export function bindAction(next: ActionSender): void {
  sender = next;
}

function sendAction(name: string, context: Record<string, string>): void {
  sender(name, context);
}

const itemSchema = z.object({ id: z.string(), label: z.string() });

const TableApi = {
  name: "Table",
  schema: z.object({
    title: z.string(),
    columns: z.array(z.string()),
    rows: z.array(z.object({ id: z.string(), cells: z.array(z.string()) })),
    action: z.enum(["show_state", "show_row", "show_pull"]).optional(),
  }),
};

const GroupedListApi = {
  name: "GroupedList",
  schema: z.object({
    title: z.string(),
    groups: z.tuple([
      z.object({ name: z.literal("big"), items: z.array(itemSchema) }),
      z.object({ name: z.literal("small"), items: z.array(itemSchema) }),
    ]),
  }),
};

const ChartApi = {
  name: "Chart",
  schema: z.object({
    title: z.string(),
    kind: z.enum(["bar", "line"]),
    labels: z.array(z.string()),
    values: z.array(z.number()),
  }),
};

const MermaidApi = {
  name: "MermaidDiagram",
  schema: z.object({
    title: z.string(),
    diagram: z.string(),
    states: z.array(z.string()),
    action: z.literal("show_state"),
  }),
};

const TableView = createComponentImplementation(TableApi, function TableView({ props }) {
  const action = props.action;
  return createElement(
    "div",
    { className: "graphical-answer" },
    createElement("h3", null, props.title),
    createElement(
      "table",
      null,
      createElement(
        "thead",
        null,
        createElement(
          "tr",
          null,
          ...props.columns.map((column) => createElement("th", { key: column }, column)),
        ),
      ),
      createElement(
        "tbody",
        null,
        ...props.rows.map((row) =>
          createElement(
            "tr",
            { key: row.id },
            ...row.cells.map((cell, index) =>
              createElement(
                "td",
                { key: `${row.id}-${index}` },
                index === 0 && action !== undefined
                  ? createElement(
                      "button",
                      { type: "button", onClick: () => sendAction(action, { id: row.id }) },
                      cell,
                    )
                  : cell,
              ),
            ),
          ),
        ),
      ),
    ),
  );
});

const GroupedListView = createComponentImplementation(GroupedListApi, function GroupedListView({ props }) {
  return createElement(
    "div",
    { className: "graphical-answer" },
    createElement("h3", null, props.title),
    ...props.groups.map((group) =>
      createElement(
        "section",
        { key: group.name },
        createElement("h4", null, group.name),
        createElement(
          "ul",
          null,
          ...group.items.map((item) => createElement("li", { key: item.id }, item.label)),
        ),
      ),
    ),
  );
});

const ChartView = createComponentImplementation(ChartApi, function ChartView({ props }) {
  const canvas = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    const element = canvas.current;
    if (element === null) return undefined;
    let chart: { destroy: () => void } | undefined;
    let cancelled = false;
    void import("chart.js/auto").then((mod) => {
      if (cancelled) return;
      chart = new mod.default(element, {
        type: props.kind,
        data: { labels: [...props.labels], datasets: [{ label: props.title, data: [...props.values] }] },
        options: { responsive: true, animation: false },
      });
    });
    return () => {
      cancelled = true;
      chart?.destroy();
    };
  }, [props.kind, props.labels, props.title, props.values]);
  return createElement(
    "div",
    { className: "graphical-answer" },
    createElement("h3", null, props.title),
    createElement("canvas", { ref: canvas }),
  );
});

const MermaidView = createComponentImplementation(MermaidApi, function MermaidView({ props }) {
  const host = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const element = host.current;
    if (element === null) return undefined;
    let cancelled = false;
    void import("mermaid").then(async (mod) => {
      if (cancelled) return;
      mod.default.initialize({ startOnLoad: false, securityLevel: "strict", theme: "neutral" });
      const id = `d${Math.random().toString(36).slice(2)}`;
      const rendered = await mod.default.render(id, props.diagram);
      if (cancelled) return;
      element.replaceChildren();
      element.insertAdjacentHTML("beforeend", rendered.svg);
      wireStates(element, props.states);
    }).catch(() => {
      if (!cancelled) element.textContent = "The diagram could not be drawn.";
    });
    return () => {
      cancelled = true;
    };
  }, [props.diagram, props.states]);
  return createElement(
    "div",
    { className: "graphical-answer" },
    createElement("h3", null, props.title),
    createElement("div", { ref: host, "data-diagram": "state" }),
  );
});

function wireStates(element: HTMLElement, states: readonly string[]): void {
  const bound = new Set<Element>();
  for (const node of element.querySelectorAll("text, span, p")) {
    const label = node.textContent?.trim() ?? "";
    if (!states.includes(label)) continue;
    const host = node.closest("g") ?? node.parentElement ?? node;
    if (bound.has(host)) continue;
    bound.add(host);
    host.setAttribute("role", "button");
    host.setAttribute("tabindex", "0");
    const fire = (): void => sendAction("show_state", { state: label });
    host.addEventListener("click", fire);
    host.addEventListener("keydown", (event) => {
      if (!(event instanceof KeyboardEvent)) return;
      if (event.key === "Enter" || event.key === " ") fire();
    });
  }
}

export function trioCatalog(): Catalog<ReactCatalogComponent> {
  return new Catalog(CATALOG_ID, MESSAGE_VERSION, [TableView, GroupedListView, ChartView, MermaidView]);
}

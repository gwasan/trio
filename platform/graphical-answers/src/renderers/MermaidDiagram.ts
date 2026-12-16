import { createElement, useEffect, useRef } from "react";
import { z } from "zod";

import { createComponentImplementation } from "@a2ui/react";

import { sendAction } from "../actions.ts";

const api = {
  name: "MermaidDiagram",
  schema: z.object({
    title: z.string(),
    diagram: z.string(),
    states: z.array(z.string()),
    action: z.string(),
    source: z.string().optional(),
  }),
};

export const renderer = createComponentImplementation(api, function MermaidView({ props }) {
  const host = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const element = host.current;
    if (element === null) return undefined;
    let cancelled = false;
    const action = props.action;
    const source = props.source;
    void import("mermaid").then(async (mod) => {
      if (cancelled) return;
      mod.default.initialize({ startOnLoad: false, securityLevel: "strict", theme: "neutral" });
      const id = `d${Math.random().toString(36).slice(2)}`;
      const rendered = await mod.default.render(id, props.diagram);
      if (cancelled) return;
      element.replaceChildren();
      element.insertAdjacentHTML("beforeend", rendered.svg);
      wireStates(element, props.states, action, source);
    }).catch(() => {
      if (!cancelled) element.textContent = "The diagram could not be drawn.";
    });
    return () => {
      cancelled = true;
    };
  }, [props.action, props.diagram, props.source, props.states]);
  return createElement(
    "div",
    { className: "graphical-answer" },
    createElement("h3", null, props.title),
    createElement("div", { ref: host, "data-diagram": "state" }),
  );
});

function wireStates(element: HTMLElement, states: readonly string[], action: string, source: string | undefined): void {
  const bound = new Set<Element>();
  for (const node of element.querySelectorAll("text, span, p")) {
    const label = node.textContent?.trim() ?? "";
    if (!states.includes(label)) continue;
    const host = node.closest("g") ?? node.parentElement ?? node;
    if (bound.has(host)) continue;
    bound.add(host);
    host.setAttribute("role", "button");
    host.setAttribute("tabindex", "0");
    const context = source === undefined ? { state: label } : { state: label, tool: source };
    const fire = (): void => sendAction(action, context);
    host.addEventListener("click", fire);
    host.addEventListener("keydown", (event) => {
      if (!(event instanceof KeyboardEvent)) return;
      if (event.key === "Enter" || event.key === " ") fire();
    });
  }
}

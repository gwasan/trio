import { createElement, useEffect, useRef } from "react";
import { z } from "zod";

import { createComponentImplementation } from "@a2ui/react";

const api = {
  name: "Chart",
  schema: z.object({
    title: z.string(),
    kind: z.enum(["bar", "line"]),
    labels: z.array(z.string()),
    values: z.array(z.number()),
  }),
};

export const renderer = createComponentImplementation(api, function ChartView({ props }) {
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

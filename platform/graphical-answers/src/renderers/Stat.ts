import { createElement } from "react";
import { z } from "zod";

import { createComponentImplementation } from "@a2ui/react";

const api = {
  name: "Stat",
  schema: z.object({
    label: z.string(),
    value: z.string(),
  }),
};

export const renderer = createComponentImplementation(api, function StatView({ props }) {
  return createElement(
    "div",
    { className: "graphical-answer", "data-stat": props.value },
    createElement("h3", null, props.label),
    createElement("p", { className: "stat" }, props.value),
  );
});

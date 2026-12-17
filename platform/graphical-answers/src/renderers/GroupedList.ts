import { createElement } from "react";
import { z } from "zod";

import { createComponentImplementation } from "@a2ui/react";

const item = z.object({ id: z.string(), label: z.string() });

const api = {
  name: "GroupedList",
  schema: z.object({
    title: z.string(),
    groups: z.array(z.object({ name: z.string(), items: z.array(item) })),
  }),
};

export const renderer = createComponentImplementation(api, function GroupedListView({ props }) {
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
          ...group.items.map((entry) => createElement("li", { key: entry.id }, entry.label)),
        ),
      ),
    ),
  );
});

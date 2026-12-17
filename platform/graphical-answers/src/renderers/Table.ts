import { createElement } from "react";
import { z } from "zod";

import { createComponentImplementation } from "@a2ui/react";

import { sendAction } from "../actions.ts";

const api = {
  name: "Table",
  schema: z.object({
    title: z.string(),
    columns: z.array(z.string()),
    rows: z.array(z.object({ id: z.string(), cells: z.array(z.string()) })),
    action: z.string().optional(),
    source: z.string().optional(),
  }),
};

export const renderer = createComponentImplementation(api, function TableView({ props }) {
  const action = props.action;
  const source = props.source;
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
                      {
                        type: "button",
                        onClick: () => sendAction(action, source === undefined ? { id: row.id } : { id: row.id, tool: source }),
                      },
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

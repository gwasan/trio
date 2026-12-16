import assert from "node:assert/strict";
import { test } from "node:test";

import { MessageProcessor } from "@a2ui/web_core/v0_9";

import { loadCatalog } from "../src/catalog.ts";
import { surface } from "../src/messages.ts";
import { catalogFile } from "../src/paths.ts";
import { loadRenderers } from "../src/renderers/load.ts";
import { validateCatalog } from "../src/schema.ts";
import { buildCatalog } from "../src/surface.ts";

test("the A2UI processor accepts a catalog table", async () => {
  const messages = surface(
    [
      {
        id: "root",
        component: "Table",
        title: "Merged pull requests",
        columns: ["number", "title"],
        rows: [{ id: "18", cells: ["18", "Record the fare"] }],
      },
    ],
    "Merged pull requests",
  );
  assert.equal(validateCatalog(messages), true);
  const catalog = loadCatalog(catalogFile());
  const processor = new MessageProcessor([buildCatalog(await loadRenderers(), catalog.components)]);
  processor.processMessages(messages as never);
  const view = processor.getSurface("graphical");
  assert.ok(view !== undefined);
  assert.equal(view.componentsModel.get("root")?.type, "Table");
});

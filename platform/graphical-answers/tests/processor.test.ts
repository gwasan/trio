import assert from "node:assert/strict";
import { test } from "node:test";

import { MessageProcessor } from "@a2ui/web_core/v0_9";

import { trioCatalog } from "../src/components.ts";
import { tableMessage } from "../src/messages.ts";
import { validateCatalog } from "../src/schema.ts";

test("the A2UI processor accepts a catalog table", () => {
  const messages = tableMessage("Merged pull requests", ["number", "title"], [{ id: "18", cells: ["18", "Record the fare"] }], "show_pull");
  assert.equal(validateCatalog(messages), true);
  const processor = new MessageProcessor([trioCatalog()]);
  processor.processMessages(messages as never);
  const surface = processor.getSurface("graphical");
  assert.ok(surface !== undefined);
  assert.equal(surface.componentsModel.get("root")?.type, "Table");
});

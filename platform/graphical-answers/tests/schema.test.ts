import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import fc from "fast-check";

import { tableMessage } from "../src/messages.ts";
import { schemaFile } from "../src/paths.ts";
import { acceptForRender } from "../src/schema-core.ts";
import { catalogSchema, validateCatalog } from "../src/schema.ts";

test("the runtime schema is the catalog file", () => {
  assert.deepEqual(catalogSchema(), JSON.parse(readFileSync(schemaFile(), "utf8")));
});

test("a catalog table is accepted and a hostile copy is not rendered", () => {
  const messages = tableMessage("Merged pull requests", ["number", "title"], [{ id: "18", cells: ["18", "Record the fare"] }], "show_pull");
  let rendered = 0;
  assert.equal(validateCatalog(messages), true);
  assert.equal(
    acceptForRender(catalogSchema(), messages, () => {
      rendered += 1;
    }),
    true,
  );
  assert.equal(rendered, 1);
  const hostile = structuredClone(messages) as { updateComponents: { components: { title: string }[] } }[];
  const component = hostile[1]?.updateComponents.components[0];
  assert.ok(component !== undefined);
  component.title = "<script>";
  rendered = 0;
  assert.equal(validateCatalog(hostile), false);
  assert.equal(
    acceptForRender(catalogSchema(), hostile, () => {
      rendered += 1;
    }),
    false,
  );
  assert.equal(rendered, 0);
});

test("agent output that fails the catalog schema is rejected and never rendered", () => {
  const schema = catalogSchema();
  fc.assert(
    fc.property(fc.jsonValue(), (value) => {
      const seen = { rendered: false };
      const accepted = acceptForRender(schema, value, () => {
        seen.rendered = true;
      });
      const valid = validateCatalog(value);
      return accepted === valid && seen.rendered === valid;
    }),
    { seed: 20261216, numRuns: 100 },
  );
});

import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import { loadCatalog } from "../src/catalog.ts";
import { surface } from "../src/messages.ts";
import { catalogFile } from "../src/paths.ts";
import { acceptForRender } from "../src/schema-core.ts";
import { buildSchema, catalogSchema, validateCatalog } from "../src/schema.ts";

const catalog = loadCatalog(catalogFile());

test("the runtime schema is built from the catalog entries", () => {
  assert.deepEqual(catalogSchema(), buildSchema(catalog));
  const names = componentConsts(catalogSchema());
  assert.deepEqual(names.sort(), catalog.components.map((component) => component.id).sort());
});

test("a catalog table is accepted and a hostile copy is not rendered", () => {
  const messages = surface(
    [
      {
        id: "root",
        component: "Table",
        title: "Merged pull requests",
        columns: ["number", "title"],
        rows: [{ id: "18", cells: ["18", "Record the fare"] }],
        action: "open_row",
      },
    ],
    "Merged pull requests",
  );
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

function componentConsts(schema: object): string[] {
  const found: string[] = [];
  walk(schema, found);
  return found;
}

function walk(node: unknown, found: string[]): void {
  if (typeof node !== "object" || node === null) return;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, found);
    return;
  }
  const record = node as Record<string, unknown>;
  const properties = record.properties;
  if (typeof properties === "object" && properties !== null && !Array.isArray(properties)) {
    const marker = (properties as Record<string, unknown>).component;
    if (typeof marker === "object" && marker !== null && typeof (marker as { const?: unknown }).const === "string") {
      found.push((marker as { const: string }).const);
    }
  }
  for (const value of Object.values(record)) walk(value, found);
}

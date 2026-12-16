// Copy this file to tests/<id>.test.ts and replace COMPONENT.
// Do not edit the agent, the portal transport, or the validator.
import assert from "node:assert/strict";
import { test } from "node:test";

import { catalogSchema, validateCatalog } from "../src/schema.ts";
import { surface } from "../src/messages.ts";

const COMPONENT = "COMPONENT";

test(`${COMPONENT} is accepted from the catalog schema and a hostile value is not rendered`, async () => {
  const schema = catalogSchema() as { $defs?: Record<string, unknown> };
  const branch = findBranch(schema, COMPONENT);
  assert.ok(branch !== undefined, `${COMPONENT} is not in the generated schema`);
  const sample = fill(branch, schema, "component") as Record<string, unknown>;
  sample.id = "root";
  sample.component = COMPONENT;
  const messages = surface([sample], "Sample");
  assert.equal(validateCatalog(messages), true);
  const hostile = structuredClone(messages) as { updateComponents?: { components?: Record<string, unknown>[] } }[];
  const component = hostile[1]?.updateComponents?.components?.[0];
  assert.ok(component !== undefined);
  const textKey = Object.keys(component).find((key) => key !== "id" && key !== "component" && typeof component[key] === "string");
  assert.ok(textKey !== undefined);
  component[textKey] = "<script>";
  assert.equal(validateCatalog(hostile), false);
  const loaded = (await import(`../src/renderers/${COMPONENT}.ts`)) as { renderer?: unknown };
  assert.ok(loaded.renderer !== undefined);
});

function findBranch(node: unknown, id: string): Record<string, unknown> | undefined {
  if (typeof node !== "object" || node === null) return undefined;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findBranch(item, id);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const record = node as Record<string, unknown>;
  const properties = record.properties;
  if (typeof properties === "object" && properties !== null && !Array.isArray(properties)) {
    const marker = (properties as Record<string, unknown>).component;
    if (typeof marker === "object" && marker !== null && (marker as { const?: unknown }).const === id) return record;
  }
  for (const value of Object.values(record)) {
    const found = findBranch(value, id);
    if (found !== undefined) return found;
  }
  return undefined;
}

function fill(node: unknown, root: { $defs?: Record<string, unknown> }, key: string): unknown {
  if (typeof node !== "object" || node === null) return "sample";
  const record = node as Record<string, unknown>;
  if (typeof record.$ref === "string") {
    const name = record.$ref.replace("#/$defs/", "");
    return fill(root.$defs?.[name], root, key);
  }
  if ("const" in record) return record.const;
  if (Array.isArray(record.enum) && record.enum.length > 0) return record.enum[0];
  if (record.type === "number") return 1;
  if (record.type === "array") return [fill(record.items, root, "item")];
  if (record.type === "object" || record.properties !== undefined) {
    const props = (record.properties ?? {}) as Record<string, unknown>;
    const required = Array.isArray(record.required) ? (record.required as string[]) : Object.keys(props);
    const filled: Record<string, unknown> = {};
    for (const name of required) filled[name] = name === "id" ? "sample" : fill(props[name], root, name);
    return filled;
  }
  return key === "id" ? "sample" : "sample";
}

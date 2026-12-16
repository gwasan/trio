import { readFileSync } from "node:fs";

import { schemaFile } from "./paths.ts";
import { acceptForRender, containsHostile, schemaAccepts } from "./schema-core.ts";

let document: object | undefined;

export function catalogSchema(): object {
  if (document !== undefined) return document;
  const parsed = JSON.parse(readFileSync(schemaFile(), "utf8")) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Fix: the graphical catalog schema is not an object.");
  }
  document = parsed;
  return parsed;
}

export function validateCatalog(value: unknown): boolean {
  return !containsHostile(value) && schemaAccepts(catalogSchema(), value);
}

export function deliverCatalog(value: unknown, render: (messages: readonly unknown[]) => void): boolean {
  return acceptForRender(catalogSchema(), value, render);
}

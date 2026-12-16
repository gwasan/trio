import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function moduleRoot(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..");
}

export function catalogFile(): string {
  return join(moduleRoot(), "catalog/intents.yaml");
}

export function schemaFile(): string {
  return join(moduleRoot(), "catalog/components.schema.json");
}

export function fixtureRoot(): string {
  return join(moduleRoot(), "fixtures");
}

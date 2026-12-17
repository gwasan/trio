import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function moduleRoot(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..");
}

export function catalogFile(): string {
  return join(moduleRoot(), "catalog/components.yaml");
}

export function clientBundleFile(): string {
  return join(moduleRoot(), "chat.js");
}

export function evalFile(): string {
  return join(moduleRoot(), "eval/requests.yaml");
}

export function fixtureRoot(): string {
  return join(moduleRoot(), "fixtures");
}

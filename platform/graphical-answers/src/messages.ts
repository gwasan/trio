import { CATALOG_ID, MESSAGE_VERSION, SURFACE_ID } from "./protocol.ts";

export function surface(components: readonly Record<string, unknown>[], title: string): unknown[] {
  return [
    {
      version: MESSAGE_VERSION,
      createSurface: { surfaceId: SURFACE_ID, catalogId: CATALOG_ID },
    },
    {
      version: MESSAGE_VERSION,
      updateComponents: { surfaceId: SURFACE_ID, components: [...components] },
    },
    {
      version: MESSAGE_VERSION,
      updateDataModel: { surfaceId: SURFACE_ID, path: "/", value: { title } },
    },
  ];
}

export function componentNames(messages: unknown): string[] {
  if (!Array.isArray(messages)) return [];
  const names: string[] = [];
  for (const message of messages) {
    if (typeof message !== "object" || message === null || !("updateComponents" in message)) continue;
    const update = (message as { updateComponents?: { components?: unknown } }).updateComponents;
    if (update === undefined || !Array.isArray(update.components)) continue;
    for (const component of update.components) {
      if (typeof component !== "object" || component === null || !("component" in component)) continue;
      const name = (component as { component?: unknown }).component;
      if (typeof name === "string" && !names.includes(name)) names.push(name);
    }
  }
  return names;
}

export function rootComponent(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  for (const message of messages) {
    if (typeof message !== "object" || message === null || !("updateComponents" in message)) continue;
    const update = (message as { updateComponents?: { components?: unknown } }).updateComponents;
    if (update === undefined || !Array.isArray(update.components)) continue;
    for (const component of update.components) {
      if (typeof component !== "object" || component === null) continue;
      const record = component as { id?: unknown; component?: unknown };
      if (record.id === "root" && typeof record.component === "string") return record.component;
    }
  }
  return componentNames(messages)[0] ?? "";
}

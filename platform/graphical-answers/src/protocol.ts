export const CATALOG_ID = "https://example.com/catalogs/trio-graphical/v1/catalog.json";
export const MESSAGE_VERSION = "v0.9";
export const SURFACE_ID = "graphical";

export const COMPONENTS = ["Table", "GroupedList", "Chart", "MermaidDiagram"] as const;
export type ComponentName = (typeof COMPONENTS)[number];

export function isComponentName(value: string): value is ComponentName {
  return (COMPONENTS as readonly string[]).includes(value);
}

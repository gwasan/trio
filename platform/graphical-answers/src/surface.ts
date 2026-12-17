import type { ReactCatalogComponent } from "@a2ui/react";
import { Catalog } from "@a2ui/web_core/v0_9";
import { basicCatalog } from "@a2ui/web_core/v0_9/basic_catalog";

import { CATALOG_ID, MESSAGE_VERSION } from "./protocol.ts";

export type CatalogPart = {
  readonly id: string;
  readonly kind: string;
};

export function buildCatalog(
  renderers: Readonly<Record<string, ReactCatalogComponent>>,
  parts: readonly CatalogPart[],
): Catalog<ReactCatalogComponent> {
  const components: ReactCatalogComponent[] = [];
  for (const part of parts) {
    if (part.kind === "basic") {
      const basic = basicCatalog.components.get(part.id);
      if (basic === undefined) throw new Error(`Fix: ${part.id} is not in the basic catalog.`);
      components.push(basic as unknown as ReactCatalogComponent);
      continue;
    }
    const renderer = renderers[part.id];
    if (renderer === undefined) throw new Error(`Fix: ${part.id} has no renderer.`);
    components.push(renderer);
  }
  return new Catalog(CATALOG_ID, MESSAGE_VERSION, components);
}

import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

import type { ReactCatalogComponent } from "@a2ui/react";

export async function loadRenderers(): Promise<Record<string, ReactCatalogComponent>> {
  const dir = dirname(fileURLToPath(import.meta.url));
  const found: Record<string, ReactCatalogComponent> = {};
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".ts") || name === "load.ts") continue;
    const id = name.slice(0, -3);
    const loaded = (await import(pathToFileURL(join(dir, name)).href)) as { renderer?: ReactCatalogComponent };
    if (loaded.renderer === undefined) throw new Error(`Fix: ${name} does not export a renderer.`);
    found[id] = loaded.renderer;
  }
  return found;
}

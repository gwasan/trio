declare module "trio-renderers" {
  import type { ReactCatalogComponent } from "@a2ui/react";

  export const renderers: Readonly<Record<string, ReactCatalogComponent>>;
}

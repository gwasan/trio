import { createRequire } from "node:module";

const load = createRequire(import.meta.url);

export const used = load("../../orders/src/internal.ts") as { readonly hidden: string };

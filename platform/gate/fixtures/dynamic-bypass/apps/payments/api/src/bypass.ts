const target = "../../orders/src/internal.ts";

export const loaded = import(target);
export const resolved = import.meta.resolve(target);
export const builtin = process.getBuiltinModule("node:module");

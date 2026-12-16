const target = "./local.ts";

export const resolved = import.meta.resolve(target);
export const bracket = import.meta["resolve"](target);

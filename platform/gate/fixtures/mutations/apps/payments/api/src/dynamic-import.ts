const name = "local.ts";

export const loaded = import("./local.ts");
export const built = import("./" + name);
export const templated = import(`./local.ts`);

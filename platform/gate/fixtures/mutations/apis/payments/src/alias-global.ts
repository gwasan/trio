const hidden = globalThis;

export const proc = hidden.process;
export const port = process.env.PORT;
export const builtin = process.getBuiltinModule("node:fs");

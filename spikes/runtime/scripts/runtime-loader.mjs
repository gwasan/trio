import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire(new URL("../package.json", import.meta.url));
let runtimeUrl = "";

const SHARED = new Set([
  "@google/adk",
  "@a2a-js/sdk",
  "@a2a-js/sdk/server",
  "@a2a-js/sdk/server/express",
  "express",
  "zod",
]);

export function initialize(data) {
  runtimeUrl = data.runtime;
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "@trio/agent-runtime") {
    if (runtimeUrl === "") throw new Error("Fix: the runtime loader has no platform package URL.");
    return { url: runtimeUrl, shortCircuit: true };
  }
  const parent = context.parentURL ?? "";
  if (SHARED.has(specifier) && parent.includes("/platform/agent-runtime/")) {
    return { url: pathToFileURL(require.resolve(specifier)).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}

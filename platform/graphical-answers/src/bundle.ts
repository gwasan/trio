import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { catalogSchema } from "./schema.ts";

let pending: Promise<string> | undefined;

export function clientSource(): Promise<string> {
  pending ??= build();
  return pending;
}

async function build(): Promise<string> {
  const esbuild = await import("esbuild");
  const result = await esbuild.build({
    absWorkingDir: dirname(fileURLToPath(import.meta.url)),
    entryPoints: [join(dirname(fileURLToPath(import.meta.url)), "client.ts")],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    write: false,
    legalComments: "none",
    define: { __TRIO_CATALOG_SCHEMA__: JSON.stringify(catalogSchema()) },
    logLevel: "silent",
  });
  const output = result.outputFiles?.[0]?.text;
  if (output === undefined || output === "") throw new Error("Fix: the chat script could not be built.");
  return output;
}

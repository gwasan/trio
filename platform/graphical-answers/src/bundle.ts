import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Plugin } from "esbuild";

import { loadCatalog } from "./catalog.ts";
import { catalogFile } from "./paths.ts";
import { catalogSchema } from "./schema.ts";

let pending: Promise<string> | undefined;

export function clientSource(): Promise<string> {
  pending ??= build();
  return pending;
}

async function build(): Promise<string> {
  const esbuild = await import("esbuild");
  const src = dirname(fileURLToPath(import.meta.url));
  const parts = loadCatalog(catalogFile()).components.map((component) => ({ id: component.id, kind: component.kind }));
  const result = await esbuild.build({
    absWorkingDir: src,
    entryPoints: [join(src, "client.ts")],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    write: false,
    legalComments: "none",
    define: {
      __TRIO_CATALOG_SCHEMA__: JSON.stringify(catalogSchema()),
      __TRIO_CATALOG_PARTS__: JSON.stringify(parts),
    },
    plugins: [rendererPlugin(src)],
    logLevel: "silent",
  });
  const output = result.outputFiles?.[0]?.text;
  if (output === undefined || output === "") throw new Error("Fix: the chat script could not be built.");
  return output;
}

function rendererPlugin(src: string): Plugin {
  return {
    name: "trio-renderers",
    setup(build) {
      build.onResolve({ filter: /^trio-renderers$/ }, () => ({ path: "trio-renderers", namespace: "trio-renderers" }));
      build.onLoad({ filter: /.*/, namespace: "trio-renderers" }, () => {
        const names = readdirSync(join(src, "renderers"))
          .filter((name) => name.endsWith(".ts") && name !== "load.ts")
          .map((name) => name.slice(0, -3));
        const imports = names.map((name) => `import { renderer as ${name} } from "./renderers/${name}.ts";`);
        return {
          contents: `${imports.join("\n")}\nexport const renderers = { ${names.join(", ")} };\n`,
          resolveDir: src,
        };
      });
    },
  };
}

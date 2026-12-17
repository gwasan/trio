import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Plugin } from "esbuild";

import { loadCatalog } from "./catalog.ts";
import { clientBundleFile } from "./paths.ts";
import { buildSchema } from "./schema.ts";

let pending: Promise<string> | undefined;

export function clientSource(): Promise<string> {
  const built = readBuiltClient();
  if (built !== undefined) return Promise.resolve(built);
  pending ??= build();
  return pending;
}

export async function writeClientBundle(file: string, sourceRoot?: string): Promise<void> {
  const source = await build(sourceRoot);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, source);
}

function readBuiltClient(): string | undefined {
  const file = clientBundleFile();
  if (!existsSync(file)) return undefined;
  const text = readFileSync(file, "utf8");
  return text === "" ? undefined : text;
}

async function build(sourceRoot?: string): Promise<string> {
  const src = sourceRoot ?? dirname(fileURLToPath(import.meta.url));
  const esbuild = await import("esbuild");
  const catalog = loadCatalog(join(src, "..", "catalog/components.yaml"));
  const parts = catalog.components.map((component) => ({ id: component.id, kind: component.kind }));
  const result = await esbuild.build({
    absWorkingDir: src,
    entryPoints: [join(src, "client.ts")],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    write: false,
    minify: true,
    legalComments: "none",
    define: {
      __TRIO_CATALOG_SCHEMA__: JSON.stringify(buildSchema(catalog)),
      __TRIO_CATALOG_PARTS__: JSON.stringify(parts),
    },
    plugins: [rendererPlugin(src), stateDiagramPlugin()],
    logLevel: "silent",
  });
  const output = result.outputFiles?.[0]?.text;
  if (output === undefined || output === "") throw new Error("Fix: the chat script could not be built.");
  return output;
}

// The catalog draws state diagrams. The other mermaid diagram chunks are what push the release tarball over 2 MiB.
function stateDiagramPlugin(): Plugin {
  return {
    name: "state-diagram-only",
    setup(build) {
      build.onResolve({ filter: /chunks\// }, (args) => {
        if (args.kind !== "dynamic-import" || args.path.includes("stateDiagram")) return null;
        return { path: args.path, namespace: "state-diagram-only" };
      });
      build.onLoad({ filter: /.*/, namespace: "state-diagram-only" }, () => ({
        contents: "export const diagram = {};\n",
        loader: "js",
      }));
    },
  };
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

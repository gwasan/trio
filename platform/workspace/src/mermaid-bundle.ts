import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import type { Plugin } from "esbuild";

let pending: Promise<string> | undefined;

export function mermaidClientSource(): Promise<string> {
  pending ??= build();
  return pending;
}

async function build(): Promise<string> {
  const esbuild = await import("esbuild");
  const root = dirname(fileURLToPath(import.meta.url));
  const result = await esbuild.build({
    absWorkingDir: root,
    stdin: {
      contents: `import mermaid from "mermaid";
mermaid.initialize({
  startOnLoad: false,
  securityLevel: "strict",
  theme: "base",
  fontFamily: "Inter, system-ui, sans-serif",
  flowchart: { htmlLabels: false, curve: "basis", padding: 28, nodeSpacing: 36, rankSpacing: 40, wrappingWidth: 240, useMaxWidth: true },
  sequence: { actorMargin: 36, messageMargin: 28, mirrorActors: false },
  themeVariables: {
    background: "#ffffff",
    primaryColor: "#ffffff",
    primaryTextColor: "#0b1f3f",
    primaryBorderColor: "#0b1f3f",
    secondaryColor: "#f6f4ef",
    tertiaryColor: "#ecfdf5",
    lineColor: "#0f766e",
    textColor: "#0b1f3f",
    mainBkg: "#ffffff",
    nodeBorder: "#0b1f3f",
    clusterBkg: "#f6f4ef",
    clusterBorder: "#e4e1d8",
    titleColor: "#0b1f3f",
    edgeLabelBackground: "#ffffff",
    actorBkg: "#ffffff",
    actorBorder: "#0b1f3f",
    actorTextColor: "#0b1f3f",
    signalColor: "#0f766e",
    signalTextColor: "#0b1f3f",
    labelBoxBkgColor: "#f6f4ef",
    labelBoxBorderColor: "#e4e1d8",
    labelTextColor: "#0b1f3f",
    loopTextColor: "#0b1f3f",
    noteBkgColor: "#f6f4ef",
    noteTextColor: "#0b1f3f",
    noteBorderColor: "#e4e1d8",
    fontFamily: "Inter, system-ui, sans-serif"
  }
});
export default mermaid;
`,
      resolveDir: root,
      sourcefile: "mermaid-entry.js",
      loader: "js",
    },
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    write: false,
    minify: true,
    legalComments: "none",
    plugins: [flowAndSequencePlugin()],
    logLevel: "silent",
  });
  const output = result.outputFiles?.[0]?.text;
  if (output === undefined || output === "") throw new Error("Fix: the diagram script could not be built.");
  return output;
}

function flowAndSequencePlugin(): Plugin {
  return {
    name: "flow-and-sequence",
    setup(build) {
      build.onResolve({ filter: /chunks\// }, (args) => {
        if (args.kind !== "dynamic-import") return null;
        if (
          args.path.includes("flowDiagram") ||
          args.path.includes("sequenceDiagram") ||
          args.path.includes("dagre") ||
          args.path.includes("chunk-")
        ) {
          return null;
        }
        return { path: args.path, namespace: "flow-and-sequence" };
      });
      build.onLoad({ filter: /.*/, namespace: "flow-and-sequence" }, () => ({
        contents: "export const diagram = {};\n",
        loader: "js",
      }));
    },
  };
}

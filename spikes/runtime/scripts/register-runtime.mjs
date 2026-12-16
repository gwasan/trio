import { register } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
register(pathToFileURL(path.join(root, "spikes/runtime/scripts/runtime-loader.mjs")).href, {
  parentURL: pathToFileURL(path.join(root, "spikes/runtime/scripts/register-runtime.mjs")).href,
  data: { runtime: pathToFileURL(path.join(root, "platform/agent-runtime/src/index.ts")).href },
});

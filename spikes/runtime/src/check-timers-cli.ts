import { repoRoot, scanConstructorSources, scanTimerSources } from "./check-timers.js";
import { fileURLToPath, path } from "./scheduler.js";

const root = repoRoot(path.dirname(fileURLToPath(import.meta.url)));
const hits = [
  ...scanTimerSources(path.join(root, "spikes/runtime/src")),
  ...scanConstructorSources(path.join(root, "apis")),
  ...scanConstructorSources(path.join(root, "screens")),
];
if (hits.length > 0) {
  for (const hit of hits) {
    console.error(`${hit.file}:${hit.line}:${hit.column} ${hit.text}`);
  }
  console.error(
    "Fix: timer APIs are allowed only inside function nodeSchedule in spikes/runtime/src/scheduler.ts. globalThis, global, process, window, self, eval, and Function are allowed only in that same file. Imports must be a relative path inside src or an allow-listed package. require and createRequire are refused. constructor access and Reflect are refused in runtime src and team folders. A non-literal element access is refused outside scheduler.ts. A scan root that does not exist or contains no files fails.",
  );
  throw new Error("timer scan failed");
}

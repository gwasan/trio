import { scanConstructorSources, scanTimerSources } from "./check-timers.js";
import { fileURLToPath, path } from "./scheduler.js";

const srcDir = fileURLToPath(new URL("../../src/", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const hits = [
  ...scanTimerSources(srcDir),
  ...scanConstructorSources(path.join(repoRoot, "apis")),
  ...scanConstructorSources(path.join(repoRoot, "screens")),
];
if (hits.length > 0) {
  for (const hit of hits) {
    console.error(`${hit.file}:${hit.line}:${hit.column} ${hit.text}`);
  }
  console.error(
    "Fix: timer APIs are allowed only inside function nodeSchedule in spikes/runtime/src/scheduler.ts. globalThis, global, process, window, self, eval, and Function are allowed only in that same file. Imports must be a relative path inside src or an allow-listed package. require and createRequire are refused. constructor access is refused in runtime src and team folders. A non-literal element access is refused outside scheduler.ts.",
  );
  throw new Error("timer scan failed");
}

import { fileURLToPath } from "node:url";

import { scanTimerSources } from "./check-timers.js";

const srcDir = fileURLToPath(new URL("../../src/", import.meta.url));
const hits = scanTimerSources(srcDir);
if (hits.length > 0) {
  for (const hit of hits) {
    console.error(`${hit.file}:${hit.line}:${hit.column} ${hit.text}`);
  }
  console.error(
    "Fix: timer APIs are allowed only inside function nodeSchedule in spikes/runtime/src/scheduler.ts. globalThis, global, process, window, self, eval, and Function are allowed only in that same file.",
  );
  throw new Error("timer scan failed");
}

import { fileURLToPath } from "node:url";

import { scanTimerSources } from "./check-timers.js";

const srcDir = fileURLToPath(new URL("../../src/", import.meta.url));
const hits = scanTimerSources(srcDir);
if (hits.length > 0) {
  for (const hit of hits) {
    process.stderr.write(`${hit.file}:${hit.line}:${hit.column} ${hit.text}\n`);
  }
  process.stderr.write(
    "Fix: timer APIs are allowed only inside function nodeSchedule in spikes/runtime/src/scheduler.ts.\n",
  );
  process.exit(1);
}

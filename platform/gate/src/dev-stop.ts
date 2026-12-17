import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { devScriptParent } from "../../../packages/cli/src/dev-ports.ts";
import { createTempDir } from "./temp-dir.ts";

export type DevStopSample = {
  readonly pnpm: string;
  readonly area: string;
};

const supportedPnpm = new Set(["10.33.4", "12.29.0"]);
const areas = new Set(["web", "api"]);

// The parent that shipped before this fix. It signals the direct child and
// exits, including when that child is still compiling and later spawns a server.
const oldDevScriptParent =
  "const {spawn}=require('node:child_process');" +
  "const parts=(process.env.TRIO_DEV_SCRIPT??'').trim().split(/\\s+/).filter(Boolean);" +
  "const command=parts[0];" +
  "if(!command) process.exit(1);" +
  "const child=spawn(command, parts.slice(1), {stdio:'inherit'});" +
  "let stopping=false;" +
  "const stop=()=>{ if(stopping) return; stopping=true;" +
  " if(child.exitCode===null && child.signalCode===null) child.kill('SIGTERM');" +
  " const timer=setTimeout(()=>process.exit(0), 1000); timer.unref();" +
  " child.once('exit', ()=>process.exit(0)); };" +
  "process.on('SIGTERM', stop); process.on('SIGINT', stop);" +
  "child.on('exit', (code, signal)=>{ if(stopping) return; process.exit(signal===null ? (code??1) : 1); });";

const compilerSource = `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {
  const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { stdio: "ignore" });
  writeFileSync(process.env.TRIO_STOP_ORPHAN, String(grand.pid) + " " + process.env.TRIO_STOP_MARK);
  process.exit(0);
});
writeFileSync(process.env.TRIO_STOP_READY, "ready");
setInterval(() => {}, 1000);
`;

let scratch: string | undefined;
let run = 0;

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function processState(pid: number): string {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const end = stat.lastIndexOf(")");
    if (end === -1) return "";
    return stat.slice(end + 2).split(" ")[0] ?? "";
  } catch {
    return "";
  }
}

function gone(pid: number): boolean {
  const state = processState(pid);
  return state === "" || state === "Z";
}

function waitUntil(check: () => boolean, ms: number): boolean {
  const deadline = Date.now() + ms;
  do {
    if (check()) return true;
    sleep(20);
  } while (Date.now() < deadline);
  return check();
}

function killPid(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // The process already exited.
  }
}

type StopResult = "clean" | "orphan" | "broken";

function runStop(source: string, sample: DevStopSample): StopResult {
  if (!supportedPnpm.has(sample.pnpm) || !areas.has(sample.area)) return "broken";
  if (scratch === undefined) {
    scratch = createTempDir("trio-dev-stop-prop-");
    writeFileSync(join(scratch, "compiler.mjs"), compilerSource);
  }
  run += 1;
  const ready = join(scratch, `ready-${run}`);
  const orphan = join(scratch, `orphan-${run}`);
  const child = spawn(process.execPath, ["-e", source], {
    cwd: scratch,
    detached: true,
    stdio: "ignore",
    env: {
      ...process.env,
      TRIO_DEV_SCRIPT: "node compiler.mjs",
      TRIO_STOP_READY: ready,
      TRIO_STOP_ORPHAN: orphan,
      TRIO_STOP_MARK: `${sample.pnpm} ${sample.area}`,
    },
  });
  child.unref();
  const pid = child.pid;
  if (pid === undefined) return "broken";
  const finish = (result: StopResult): StopResult => {
    killPid(pid);
    return result;
  };
  if (!waitUntil(() => existsSync(ready), 2_000)) return finish("broken");
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return finish("broken");
  }
  if (!waitUntil(() => gone(pid), 3_000)) return finish("broken");
  if (!existsSync(orphan)) return "broken";
  const text = readFileSync(orphan, "utf8").trim();
  const space = text.indexOf(" ");
  const grand = Number(text.slice(0, space));
  const mark = text.slice(space + 1);
  if (!Number.isInteger(grand) || grand <= 0 || mark !== `${sample.pnpm} ${sample.area}`) return "broken";
  // A killed grandchild is gone within this window. One that was never signalled stays up.
  if (waitUntil(() => gone(grand), 500)) return "clean";
  killPid(grand);
  return "orphan";
}

/** Stopping the dev parent leaves no server, on pnpm 10.33.4 and 12.29.0. */
export function devStopLeavesNoServer(sample: DevStopSample): boolean {
  const result = runStop(devScriptParent, sample);
  if (result === "broken") throw new Error(`dev stop did not run for ${sample.pnpm} ${sample.area}`);
  return result === "clean";
}

/** The old parent signals the compiler and exits. The server it spawns stays up. */
export function oldDevStopLeavesNoServer(sample: DevStopSample): boolean {
  const result = runStop(oldDevScriptParent, sample);
  if (result === "broken") throw new Error(`old dev stop did not run for ${sample.pnpm} ${sample.area}`);
  return result === "clean";
}

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel, Worker, receiveMessageOnPort, type MessagePort } from "node:worker_threads";

type SchemaRun = {
  readonly status: number | null;
  readonly stdout: string;
};

type Client = {
  readonly port: MessagePort;
  readonly flag: Int32Array;
  readonly worker: Worker;
};

let client: Client | undefined;
let workerDisabled = false;

function threadUrl(): URL {
  const here = fileURLToPath(import.meta.url);
  const dir = dirname(here);
  const preferred = here.endsWith(".ts") ? "schema-check-thread.ts" : "schema-check-thread.js";
  const alternate = preferred.endsWith(".ts") ? "schema-check-thread.js" : "schema-check-thread.ts";
  const file = join(dir, preferred);
  return pathToFileURL(existsSync(file) ? file : join(dir, alternate));
}

function clientFor(): Client {
  if (client !== undefined) return client;
  const sab = new SharedArrayBuffer(8);
  const flag = new Int32Array(sab);
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(threadUrl(), {
    execArgv: ["--experimental-strip-types"],
    workerData: { sab, port: port2 },
    transferList: [port2],
  });
  worker.unref();
  client = { port: port1, flag, worker };
  return client;
}

function ask(bin: string, schema: string, file: string): SchemaRun {
  const current = clientFor();
  Atomics.store(current.flag, 0, 0);
  current.port.postMessage({ bin, schema, file });
  const wait = Atomics.wait(current.flag, 0, 0, 15_000);
  if (wait === "timed-out") throw new Error("the schema worker timed out");
  const message = receiveMessageOnPort(current.port);
  if (message === undefined || typeof message.message !== "string") throw new Error("the schema worker returned nothing");
  const parsed = JSON.parse(message.message) as { code?: unknown; out?: unknown; error?: unknown };
  if (typeof parsed.code !== "number" || typeof parsed.out !== "string") {
    throw new Error(typeof parsed.error === "string" ? parsed.error : "the schema worker failed");
  }
  return { status: parsed.code, stdout: parsed.out };
}

function spawnCheck(bin: string, schema: string, file: string): SchemaRun {
  const result = spawnSync(
    bin,
    ["--schemafile", schema, "--output-format", "json", "--color", "never", "--verbose", file],
    { encoding: "utf8" },
  );
  return { status: result.status, stdout: result.stdout ?? "" };
}

/** The check-jsonschema CLI. A live process serves repeats; a failed start uses one process per file. */
export function runCheckJsonschema(bin: string, schema: string, file: string): SchemaRun {
  if (!workerDisabled) {
    try {
      return ask(bin, schema, file);
    } catch {
      workerDisabled = true;
      const pid = client === undefined ? 0 : Atomics.load(client.flag, 1);
      if (pid > 0) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // The checker already exited.
        }
      }
      client?.worker.terminate();
    }
  }
  return spawnCheck(bin, schema, file);
}

/** CPU of the live checker. It is not a waited child, so /proc/self/stat does not include it yet. */
export function schemaWorkerCpuMicros(): number {
  if (client === undefined || workerDisabled) return 0;
  const pid = Atomics.load(client.flag, 1);
  if (pid <= 0) return 0;
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
    const utime = Number(fields[11]);
    const stime = Number(fields[12]);
    if (!Number.isFinite(utime) || !Number.isFinite(stime)) return 0;
    return ((utime + stime) * 1_000_000) / 100;
  } catch {
    return 0;
  }
}

process.on("exit", () => {
  if (client === undefined) return;
  const pid = Atomics.load(client.flag, 1);
  if (pid > 0) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The checker already exited.
    }
  }
});

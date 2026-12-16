import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface, type Interface } from "node:readline";
import { workerData, type MessagePort } from "node:worker_threads";

type Request = {
  readonly bin: string;
  readonly schema: string;
  readonly doc: unknown;
};

type Session = {
  readonly schema: string;
  readonly mtimeMs: number;
  readonly child: ChildProcessWithoutNullStreams;
  readonly lines: Interface;
  pending: ((line: string) => void) | undefined;
  readonly generation: number;
};

const data = workerData as { sab: SharedArrayBuffer; port: MessagePort };
const flag = new Int32Array(data.sab);
const port = data.port;
const script = join(dirname(fileURLToPath(import.meta.url)), "spec-schema-worker.py");

let session: Session | undefined;
let generation = 0;

function pythonBin(checkJsonschema: string): string {
  const sibling = join(dirname(checkJsonschema), "python");
  return existsSync(sibling) ? sibling : "python3";
}

function stop(current: Session | undefined): void {
  current?.child.kill();
}

function start(schema: string, bin: string): Session {
  const current = session;
  generation += 1;
  const id = generation;
  stop(current);
  const child = spawn(pythonBin(bin), ["-u", script, schema], { stdio: ["pipe", "pipe", "pipe"] });
  const lines = createInterface({ input: child.stdout });
  const next: Session = {
    schema,
    mtimeMs: statSync(schema).mtimeMs,
    child,
    lines,
    pending: undefined,
    generation: id,
  };
  lines.on("line", (line) => {
    if (next.generation !== generation) return;
    const pending = next.pending;
    next.pending = undefined;
    pending?.(line);
  });
  child.on("exit", () => {
    if (next.generation !== generation) return;
    const pending = next.pending;
    next.pending = undefined;
    pending?.(JSON.stringify({ ok: false, detail: "the spec schema worker stopped." }));
  });
  return next;
}

port.on("message", (request: Request) => {
  const mtimeMs = statSync(request.schema).mtimeMs;
  if (session === undefined || session.schema !== request.schema || session.mtimeMs !== mtimeMs) {
    session = start(request.schema, request.bin);
  }
  const current = session;
  current.pending = (line) => {
    port.postMessage(line);
    Atomics.store(flag, 0, 1);
    Atomics.notify(flag, 0);
  };
  current.child.stdin.write(`${JSON.stringify(request.doc)}\n`);
});

process.on("exit", () => stop(session));

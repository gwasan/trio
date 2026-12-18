import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { workerData, type MessagePort } from "node:worker_threads";

type Request = {
  readonly bin: string;
  readonly schema: string;
  readonly file: string;
};

/**
 * check-jsonschema spends most of its time starting. The gate validates the
 * same way many times, so one process answers on stdin. The reply is the CLI's
 * JSON and exit code.
 */
const script = `
import json, sys
from click.testing import CliRunner
from check_jsonschema.cli.main_command import main

runner = CliRunner()
for line in sys.stdin:
    line = line.strip()
    if line == "":
        continue
    try:
        req = json.loads(line)
        result = runner.invoke(
            main,
            [
                "--schemafile",
                req["schema"],
                "--output-format",
                "json",
                "--color",
                "never",
                "--verbose",
                req["file"],
            ],
        )
        payload = {"code": result.exit_code, "out": result.output}
    except Exception as error:
        payload = {"code": None, "out": "", "error": str(error)}
    sys.stdout.write(json.dumps(payload) + chr(10))
    sys.stdout.flush()
`;

const data = workerData as { sab: SharedArrayBuffer; port: MessagePort };
const flag = new Int32Array(data.sab);
const port = data.port;

let child: ChildProcessWithoutNullStreams | undefined;
let generation = 0;
let pending: ((line: string) => void) | undefined;
let buffer = "";

function pythonBin(bin: string): string {
  const sibling = join(dirname(bin), "python3");
  if (existsSync(sibling)) return sibling;
  const python = join(dirname(bin), "python");
  return existsSync(python) ? python : "python3";
}

function deliver(line: string): void {
  const wait = pending;
  pending = undefined;
  wait?.(line);
}

function start(bin: string): ChildProcessWithoutNullStreams {
  generation += 1;
  const id = generation;
  child?.kill();
  buffer = "";
  const next = spawn(pythonBin(bin), ["-u", "-c", script], { stdio: ["pipe", "pipe", "pipe"] });
  next.stdout.setEncoding("utf8");
  next.stderr.on("data", () => {});
  next.unref();
  child = next;
  if (next.pid !== undefined) Atomics.store(flag, 1, next.pid);
  next.stdout.on("data", (chunk: string) => {
    if (id !== generation) return;
    buffer += chunk;
    const nl = buffer.indexOf("\n");
    if (nl < 0) return;
    const line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    deliver(line);
  });
  next.on("exit", () => {
    if (id !== generation) return;
    deliver(JSON.stringify({ code: null, out: "", error: "the schema worker stopped" }));
  });
  return next;
}

port.on("message", (request: Request) => {
  const current = child === undefined || child.exitCode !== null ? start(request.bin) : child;
  pending = (line) => {
    port.postMessage(line);
    Atomics.store(flag, 0, 1);
    Atomics.notify(flag, 0);
  };
  current.stdin.write(`${JSON.stringify({ schema: request.schema, file: request.file })}\n`);
});

process.on("exit", () => child?.kill());

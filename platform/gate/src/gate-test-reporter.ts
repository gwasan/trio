import { openSync, writeSync } from "node:fs";

type TestEvent = {
  readonly type?: string;
  readonly data?: {
    readonly name?: string;
    readonly file?: string;
    readonly details?: { readonly error?: { readonly message?: string } };
  };
};

function clean(value: string): string {
  return value.replaceAll("\t", " ").replaceAll("\n", " ").trim();
}

let flightFd: number | undefined;
let stdoutBlocking = false;
const pause = new Int32Array(new SharedArrayBuffer(4));

function record(text: string): void {
  const path = process.env.TRIO_GATE_TEST_FLIGHT;
  if (path === undefined || path === "") return;
  if (flightFd === undefined) flightFd = openSync(path, "a");
  writeSync(flightFd, text);
}

/** A full non-blocking pipe throws EAGAIN from writeSync and kills the reporter. */
function useBlockingStdout(): void {
  if (stdoutBlocking) return;
  stdoutBlocking = true;
  const handle = (process.stdout as { _handle?: { setBlocking?: (blocking: boolean) => void } })._handle;
  handle?.setBlocking?.(true);
}

function writeStdout(text: string): void {
  useBlockingStdout();
  const bytes = Buffer.from(text);
  let offset = 0;
  while (offset < bytes.length) {
    try {
      const wrote = writeSync(1, bytes, offset, bytes.length - offset);
      if (wrote <= 0) return;
      offset += wrote;
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
      if (code !== "EAGAIN" && code !== "EWOULDBLOCK") throw error;
      Atomics.wait(pause, 0, 0, 2);
    }
  }
}

/** Tests that started and had not passed or failed when the record was written. */
export function inFlightTests(recordText: string): string[] {
  const open = new Set<string>();
  for (const line of recordText.split("\n")) {
    const [kind, name] = line.split("\t");
    if (name === undefined || name === "") continue;
    if (kind === "start") open.add(name);
    if (kind === "end" || kind === "fail") open.delete(name);
  }
  return [...open];
}

/**
 * Writes each test start and failure with writeSync.
 * A killed test process still leaves the name in the flight file and on stdout.
 */
export default async function* gateTestReporter(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  for await (const event of source) {
    const name = event.data?.name ?? "";
    const file = event.data?.file ?? "";
    if (name === "") continue;
    if (event.type === "test:start") {
      const text = `start\t${clean(name)}\t${clean(file)}\n`;
      record(text);
      writeStdout(`gate-test start ${clean(name)}\n`);
      yield text;
      continue;
    }
    if (event.type !== "test:pass" && event.type !== "test:fail") continue;
    const message = event.data?.details?.error?.message ?? "";
    const kind = event.type === "test:fail" ? "fail" : "end";
    const text = `${kind}\t${clean(name)}\t${clean(file)}\t${clean(message)}\n`;
    record(text);
    if (event.type === "test:fail") writeStdout(`gate-test fail ${clean(name)}\n${message}\n`);
    yield text;
  }
}

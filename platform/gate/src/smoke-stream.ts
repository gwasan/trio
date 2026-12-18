import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

import fc from "fast-check";

import { repoRoot } from "./repo-root.ts";
import { createTempDir } from "./temp-dir.ts";

const root = repoRoot(import.meta.url);
const teams = ["payments", "orders", "catalog", "accounts", "support"];

export type SmokeStreamSample = {
  readonly failed: number;
  readonly status: number;
};

export const smokeStreamSample: fc.Arbitrary<SmokeStreamSample> = fc.record({
  failed: fc.integer({ min: 0, max: teams.length * 2 - 1 }),
  status: fc.constantFrom(500, 502, 503),
});

const oldRunSmoke = `run_smoke() {
  local base="$1"
  local attempts="\${TRIO_SMOKE_ATTEMPTS:-60}"
  local interval="\${TRIO_SMOKE_INTERVAL:-10}"
  local log attempt ok
  log="$(mktemp)"
  ok=0
  for ((attempt = 1; attempt <= attempts; attempt++)); do
    if node "$HERE/smoke-run.mjs" --config "$CONFIG" --base-url "$base" >"$log" 2>&1; then
      ok=1
      break
    fi
    if ((attempt < attempts)); then
      sleep "$interval"
    fi
  done
  cat "$log"
  rm -f "$log"
  if ((ok == 0)); then
    echo "Fix: the smoke test failed." >&2
    exit 1
  fi
  echo "smoke: ok"
}
`;

let oldScript: string | undefined;

function prefixScript(): string {
  if (oldScript !== undefined) return oldScript;
  const source = readFileSync(join(root, "deploy/aws/trio-deploy.sh"), "utf8");
  const start = source.indexOf("whole_number() {");
  const end = source.indexOf('if [[ "$cmd" == "smoke" && -n "$BASE_URL" ]]; then');
  if (start === -1 || end === -1 || end < start) throw new Error("smoke runner not found in trio-deploy.sh");
  const dir = createTempDir("trio-smoke-prefix-");
  oldScript = join(dir, "trio-deploy.sh");
  const here = join(root, "deploy/aws");
  const copied = (source.slice(0, start) + oldRunSmoke + "\n" + source.slice(end)).replace(
    'HERE="$(cd "$(dirname "$0")" && pwd)"',
    `HERE="${here}"`,
  );
  if (!copied.includes(`HERE="${here}"`)) throw new Error("could not point the pre-fix script at deploy/aws");
  writeFileSync(oldScript, copied);
  return oldScript;
}

type Observation = {
  readonly streamed: boolean;
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
};

function labelFor(index: number): { path: string; label: string } {
  const team = teams[Math.floor(index / 2)] ?? "payments";
  if (index % 2 === 0) return { path: `/${team}/health`, label: `${team} web` };
  return { path: `/${team}/api/health`, label: `${team} api` };
}

async function observe(script: string, sample: SmokeStreamSample): Promise<Observation> {
  const target = labelFor(sample.failed);
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const server = createServer((request, response) => {
    if (request.method === "POST" && request.url === "/agent/round-trip") {
      void held.then(() => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ status: "ok", reply: "ready" }));
      });
      return;
    }
    if (request.url === target.path) {
      response.writeHead(sample.status, { "content-type": "text/plain" });
      response.end("down");
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: "ok" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const child = spawn(
    "bash",
    [script, "smoke", "--config", join(root, "trio.config.yaml"), "--base-url", `http://127.0.0.1:${port}`],
    {
      cwd: join(root, "deploy/aws"),
      env: { ...process.env, TRIO_SMOKE_ATTEMPTS: "1", TRIO_SMOKE_TIMEOUT: "20" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  let exited = false;
  let released = false;
  let streamed = false;
  const failLine = `fail: ${target.label} HTTP ${sample.status}`;
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
    if (!released && stdout.includes(failLine)) streamed = true;
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const exit = new Promise<number | null>((resolve) => child.on("exit", (code) => {
    exited = true;
    resolve(code);
  }));
  const deadline = Date.now() + 1500;
  while (!streamed && !exited && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  if (!exited && !streamed) await new Promise((resolve) => setTimeout(resolve, 300));
  released = true;
  release();
  let timer: NodeJS.Timeout | undefined;
  const status = await Promise.race([
    exit,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), 10000);
    }),
  ]);
  clearTimeout(timer);
  if (status === null) child.kill("SIGKILL");
  server.closeAllConnections();
  server.close();
  return { streamed, status, stdout, stderr };
}

let observer: string | undefined;

function observerPath(): string {
  if (observer !== undefined) return observer;
  const dir = createTempDir("trio-smoke-observer-");
  observer = join(dir, "observe.ts");
  const moduleUrl = new URL("./smoke-stream.ts", import.meta.url).href;
  writeFileSync(
    observer,
    [
      `import { writeFileSync } from "node:fs";`,
      `import { observeForProperty } from ${JSON.stringify(moduleUrl)};`,
      `const [script, failed, status, out] = process.argv.slice(2);`,
      `const result = await observeForProperty(script ?? "", { failed: Number(failed), status: Number(status) });`,
      `writeFileSync(out ?? "", JSON.stringify(result));`,
      "",
    ].join("\n"),
  );
  return observer;
}

export function observeForProperty(script: string, sample: SmokeStreamSample): Promise<Observation> {
  return observe(script, sample);
}

let counter = 0;
const cache = new Map<string, boolean>();

function holds(script: string, sample: SmokeStreamSample, key: string): boolean {
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  counter += 1;
  const out = join(createTempDirForResults(), `result-${counter}.json`);
  const run = spawnSync(
    process.execPath,
    ["--experimental-strip-types", observerPath(), script, String(sample.failed), String(sample.status), out],
    { encoding: "utf8", timeout: 25000 },
  );
  if (run.status !== 0 || !existsSync(out)) {
    throw new Error(`smoke observer failed: ${run.stderr ?? ""}`);
  }
  const result = JSON.parse(readFileSync(out, "utf8")) as Observation;
  const target = labelFor(sample.failed);
  const failLine = `fail: ${target.label} HTTP ${sample.status}`;
  const all = `${result.stdout}${result.stderr}`;
  const reported =
    result.status === 1 &&
    result.stdout.split("\n").includes(failLine) &&
    all.includes(`Fix: ${target.label} failed. HTTP ${sample.status}`) &&
    /^Fix: /m.test(result.stderr);
  const value = result.streamed && reported;
  cache.set(key, value);
  return value;
}

let resultsDir: string | undefined;
function createTempDirForResults(): string {
  resultsDir ??= createTempDir("trio-smoke-results-");
  return resultsDir;
}

export function smokeStreamsResults(sample: SmokeStreamSample): boolean {
  return holds(join(root, "deploy/aws/trio-deploy.sh"), sample, `current:${sample.failed}:${sample.status}`);
}

export function oldSmokeStreamsResults(sample: SmokeStreamSample): boolean {
  return holds(prefixScript(), sample, `prefix:${sample.failed}:${sample.status}`);
}

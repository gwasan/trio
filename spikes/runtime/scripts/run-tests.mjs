import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const timeoutMs = Number(process.env.SPIKE_TEST_TIMEOUT_MS ?? 30_000);
const requested = process.argv.slice(2);
const files =
  requested.length > 0
    ? requested
    : readdirSync(path.join(root, "dist/tests"))
        .filter((name) => name.endsWith(".test.js"))
        .sort()
        .map((name) => path.join(root, "dist/tests", name));

if (files.length === 0) {
  process.stderr.write("No spike test files to run.\n");
  process.exit(1);
}

const groups = new Set();

function killGroup(pid, signal) {
  if (!pid || pid < 1) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // The group has already exited.
  }
}

function stopGroup(pid) {
  killGroup(pid, "SIGTERM");
  killGroup(pid, "SIGKILL");
}

function stopAll() {
  for (const pid of groups) stopGroup(pid);
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    stopAll();
    process.exit(1);
  });
}
process.on("exit", () => {
  stopAll();
});

function runFile(file) {
  return new Promise((resolve) => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    // Drop the Actions token so the suite does not post a status.
    // CI stays. A missing or empty token fails the tester with or without CI.
    delete env.GH_TOKEN;
    delete env.GITHUB_TOKEN;
    const child = spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        "--import",
        pathToFileURL(path.join(root, "scripts/register-runtime.mjs")).href,
        "--test",
        `--test-timeout=${timeoutMs}`,
        "--test-force-exit",
        file,
      ],
      { stdio: "inherit", env, detached: true },
    );
    const pid = child.pid ?? 0;
    if (pid > 0) {
      groups.add(pid);
      process.stderr.write(`spawned ${pid}\n`);
    }
    const killer = setTimeout(() => {
      stopGroup(pid);
    }, timeoutMs + 1_000);
    const finish = (code) => {
      clearTimeout(killer);
      groups.delete(pid);
      stopGroup(pid);
      resolve(code);
    };
    child.on("error", () => finish(1));
    child.on("exit", (code, signal) => {
      if (signal) {
        process.stderr.write(`Killed ${file} after ${timeoutMs}ms (${signal}).\n`);
        finish(1);
        return;
      }
      finish(code ?? 1);
    });
  });
}

let status = 0;
for (const file of files) {
  const code = await runFile(file);
  if (code !== 0) status = code;
}
process.exit(status);

import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

function runFile(file) {
  return new Promise((resolve) => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(
      process.execPath,
      ["--test", `--test-timeout=${timeoutMs}`, "--test-force-exit", file],
      { stdio: "inherit", env },
    );
    const killer = setTimeout(() => {
      child.kill("SIGKILL");
    }, timeoutMs + 1_000);
    child.on("exit", (code, signal) => {
      clearTimeout(killer);
      if (signal) {
        process.stderr.write(`Killed ${file} after ${timeoutMs}ms (${signal}).\n`);
        resolve(1);
        return;
      }
      resolve(code ?? 1);
    });
  });
}

let status = 0;
for (const file of files) {
  const code = await runFile(file);
  if (code !== 0) status = code;
}
process.exit(status);

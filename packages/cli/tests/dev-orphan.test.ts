import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";

import { createTempDir, deleteTempDir } from "../../../platform/gate/src/temp-dir.ts";
import { devPortsFile, writeDevPorts } from "../src/dev-ports.ts";
import { trioRootFrom } from "../src/version.ts";

const trio = trioRootFrom(import.meta.url);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("Fix: could not reserve a local port."));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

function portBusy(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(true));
    server.listen(port, "127.0.0.1", () => {
      server.close(() => resolve(false));
    });
  });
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

function liveProcessesUnder(dir: string): string[] {
  const root = `${dir}/`;
  const found: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (!/^[0-9]+$/.test(entry)) continue;
    const state = processState(Number(entry));
    if (state === "" || state === "Z") continue;
    let cwd = "";
    try {
      cwd = readlinkSync(join("/proc", entry, "cwd"));
    } catch {
      continue;
    }
    if (cwd !== dir && !cwd.startsWith(root)) continue;
    let cmd = "";
    try {
      cmd = readFileSync(join("/proc", entry, "cmdline")).toString().replaceAll("\0", " ");
    } catch {
      cmd = "";
    }
    found.push(`${entry} ${state} ${cmd} cwd=${cwd}`);
  }
  return found;
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The dev process already exited.
    }
  }
}

test("stopping pnpm dev while a compiler is running leaves no listener", { timeout: 90_000 }, async () => {
  const dir = createTempDir("trio-dev-orphan-");
  const portal = await freePort();
  const web = await freePort();
  const api = await freePort();
  const cli = join(trio, "packages/cli/src/cli.ts");
  const compiler = join(dir, "compiler.mjs");
  const server = join(dir, "server.mjs");
  const pidFile = join(dir, "portal.pid");
  writeFileSync(
    compiler,
    [
      "import { spawn } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "const delay = Number(process.argv[2]);",
      "let scheduled = false;",
      "process.on('SIGTERM', () => {",
      "  if (scheduled) return;",
      "  scheduled = true;",
      "  setTimeout(() => {",
      `    const child = spawn(process.execPath, [${JSON.stringify(server)}], { stdio: 'ignore', env: process.env });`,
      "    child.unref();",
      "    writeFileSync(join(process.cwd(), 'spawned'), String(child.pid));",
      "    console.log('spawned', child.pid);",
      "  }, delay);",
      "});",
      "process.on('SIGINT', () => {});",
      "console.log('compiling');",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"),
  );
  writeFileSync(
    server,
    [
      "import { createServer } from 'node:net';",
      "process.on('SIGTERM', () => {});",
      "process.on('SIGINT', () => {});",
      "const port = Number(process.env.PORT);",
      "createServer().listen(port, '127.0.0.1');",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({
      name: "dev-orphan-app",
      private: true,
      scripts: { dev: `node --experimental-strip-types ${cli} dev` },
    })}\n`,
  );
  mkdirSync(join(dir, "config"), { recursive: true });
  mkdirSync(join(dir, "apps/payments/web"), { recursive: true });
  mkdirSync(join(dir, "apps/payments/api"), { recursive: true });
  writeFileSync(
    join(dir, "apps/payments/web/package.json"),
    `${JSON.stringify({ private: true, scripts: { dev: `node ${compiler} 400` } })}\n`,
  );
  writeFileSync(
    join(dir, "apps/payments/api/package.json"),
    `${JSON.stringify({ private: true, scripts: { dev: `node ${compiler} 1500` } })}\n`,
  );
  writeDevPorts(devPortsFile(dir), {
    portal,
    webBase: 19000,
    apiBase: 19100,
    teams: { payments: { web, api } },
  });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CI: "true",
    TRIO_DEV_SECRETS: "1",
    TRIO_SECRETS_FILE: join(dir, "test-results/portal.secret"),
    TRIO_DEV_PID_FILE: pidFile,
  };
  delete env.PORT;
  let dev: ChildProcess | undefined;
  let log = "";
  try {
    dev = spawn("pnpm", ["dev"], { cwd: dir, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    dev.stdout?.on("data", (chunk: Buffer) => {
      log += chunk.toString();
    });
    dev.stderr?.on("data", (chunk: Buffer) => {
      log += chunk.toString();
    });
    const deadline = Date.now() + 30_000;
    let up = false;
    while (Date.now() < deadline) {
      const compiling = log.split("compiling").length - 1;
      if (compiling >= 2) {
        try {
          const response = await fetch(`http://127.0.0.1:${portal}/health`, { signal: AbortSignal.timeout(500) });
          if (response.ok) {
            up = true;
            break;
          }
        } catch {
          // The portal is still starting.
        }
      }
      if (dev.exitCode !== null) break;
      await sleep(50);
    }
    assert.equal(up, true, log);
    const portalPid = Number(readFileSync(pidFile, "utf8").trim());
    assert.equal(Number.isInteger(portalPid) && portalPid > 0, true, log);
    process.kill(portalPid, "SIGTERM");
    const status = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`pnpm did not exit\n${log}`)), 15_000);
      dev?.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code ?? 1);
      });
    });
    if (dev.pid !== undefined) {
      try {
        process.kill(-dev.pid, "SIGTERM");
      } catch {
        // The process group already exited.
      }
    }
    await sleep(3_000);
    const left = liveProcessesUnder(dir);
    assert.equal(status, 0, log);
    assert.equal(log.includes("ELIFECYCLE"), false, log);
    assert.equal(log.includes("Command failed"), false, log);
    assert.deepEqual(left, [], `${left.join("\n")}\n${log}`);
    assert.equal(await portBusy(portal), false, `portal ${portal} still listening\n${log}`);
    assert.equal(await portBusy(web), false, `web ${web} still listening\n${log}`);
    assert.equal(await portBusy(api), false, `api ${api} still listening\n${log}`);
  } finally {
    killGroup(dev?.pid);
    await sleep(100);
    deleteTempDir(dir);
  }
});

import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";

import { dynamicBypassProblems } from "../../../platform/gate/src/check-dynamic.ts";
import { createTempDir, deleteTempDir } from "../../../platform/gate/src/temp-dir.ts";
import { addTeam } from "../src/add-team.ts";
import { devPortsFile, readDevPorts, writeDevPorts } from "../src/dev-ports.ts";
import { createApp } from "../src/new-app.ts";
import { trioRootFrom } from "../src/version.ts";

const trio = trioRootFrom(import.meta.url);

function run(
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): { status: number | null; output: string } {
  const result = spawnSync(command, [...args], {
    cwd,
    encoding: "utf8",
    env,
    timeout: 300_000,
    maxBuffer: 20 * 1024 * 1024,
  });
  return { status: result.status, output: `${result.stdout ?? ""}\n${result.stderr ?? ""}` };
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

function tail(text: string): string {
  return text.trim().split("\n").slice(-40).join("\n");
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // The dev process already exited.
  }
}

async function stopDev(child: ChildProcess | undefined): Promise<void> {
  const pid = child?.pid;
  if (child === undefined || pid === undefined) return;
  const exited = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    child.once("exit", () => resolve());
  });
  signalGroup(pid, "SIGTERM");
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2_000))]);
  signalGroup(pid, "SIGKILL");
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1_000))]);
}

async function removeDir(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      deleteTempDir(dir);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  deleteTempDir(dir);
}

function devEnv(dir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CI: "true",
    TRIO_DEV_SECRETS: "1",
    TRIO_SECRETS_FILE: join(dir, "test-results/portal.secret"),
  };
  delete env.PORT;
  return env;
}

async function settleDev(
  child: ChildProcess,
  url: string,
  agents: string,
): Promise<"clean" | "agents" | "dead" | "timeout"> {
  const deadline = Date.now() + 60_000;
  let upAt = 0;
  while (Date.now() < deadline) {
    if (existsSync(agents)) return "agents";
    if (child.exitCode !== null || child.signalCode !== null) return "dead";
    if (upAt === 0) {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(1_000) });
        if (response.ok) upAt = Date.now();
      } catch {
        // The server is still starting.
      }
    } else if (Date.now() - upAt >= 2_000 && !existsSync(agents)) {
      return "clean";
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return existsSync(agents) ? "agents" : "timeout";
}

test("pnpm dev then pnpm gate leaves no team AGENTS.md", { timeout: 600_000 }, async () => {
  const dir = createTempDir("trio-dev-gate-");
  const pack = process.env.TRIO_GATE_PACK;
  const schema = process.env.TRIO_JSONSCHEMA_BIN;
  process.env.TRIO_GATE_PACK = "1";
  const bundled = join(trio, ".venv/bin/check-jsonschema");
  if (existsSync(bundled)) process.env.TRIO_JSONSCHEMA_BIN = bundled;
  let dev: ChildProcess | undefined;
  let log = "";
  try {
    assert.equal(createApp(dir), 0);
    assert.equal(addTeam("payments", dir, "nextjs"), 0);
    const installed = run("pnpm", ["install", "--frozen-lockfile"], dir, { ...process.env, CI: "true" });
    assert.equal(installed.status, 0, tail(installed.output));
    const file = devPortsFile(dir);
    const ports = readDevPorts(file);
    const team = ports.teams.payments;
    assert.ok(team);
    const portal = await freePort();
    const web = await freePort();
    writeDevPorts(file, { ...ports, portal, teams: { ...ports.teams, payments: { web, api: team.api } } });
    const agents = join(dir, "apps/payments/web/AGENTS.md");
    dev = spawn("pnpm", ["dev"], { cwd: dir, env: devEnv(dir), detached: true, stdio: ["ignore", "pipe", "pipe"] });
    dev.stdout?.setEncoding("utf8");
    dev.stderr?.setEncoding("utf8");
    dev.stdout?.on("data", (chunk: string) => {
      log += chunk;
    });
    dev.stderr?.on("data", (chunk: string) => {
      log += chunk;
    });
    const outcome = await settleDev(dev, `http://127.0.0.1:${web}/health`, agents);
    await stopDev(dev);
    dev = undefined;
    assert.equal(outcome, "clean", tail(log));
    assert.equal(existsSync(agents), false);
    const gated = run("pnpm", ["gate"], dir, devEnv(dir));
    assert.equal(gated.status, 0, tail(gated.output));
    assert.equal(existsSync(agents), false);
    writeFileSync(agents, "# notes\n");
    const problems = dynamicBypassProblems(dir, trio);
    assert.ok(
      problems.some((line) => line.includes("apps/payments/web/AGENTS.md") && line.includes("a .md file")),
      problems.join("\n"),
    );
  } finally {
    await stopDev(dev);
    if (pack === undefined) delete process.env.TRIO_GATE_PACK;
    else process.env.TRIO_GATE_PACK = pack;
    if (schema === undefined) delete process.env.TRIO_JSONSCHEMA_BIN;
    else process.env.TRIO_JSONSCHEMA_BIN = schema;
    await removeDir(dir);
  }
});

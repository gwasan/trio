import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import { parse, stringify } from "yaml";

export type TeamPorts = { readonly web: number; readonly api: number };

export type DevPorts = {
  readonly portal: number;
  readonly webBase: number;
  readonly apiBase: number;
  readonly teams: Readonly<Record<string, TeamPorts>>;
};

export type DevPackage = {
  readonly team: string;
  readonly area: "web" | "api";
  readonly hasDevScript: boolean;
  readonly cwd: string;
};

export type DevProcess = {
  readonly role: "portal" | "web" | "api";
  readonly team?: string;
  readonly cwd: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly port: number;
};

const TEAM_NAME = /^[a-z][a-z0-9-]{0,31}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function portNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`Fix: ${label} must be a port from 1 to 65535.`);
  }
  return value;
}

export function readDevPorts(file: string): DevPorts {
  if (!existsSync(file)) {
    throw new Error("Fix: config/dev-ports.yaml is missing. It sets the portal port and each team's web and api ports.");
  }
  const document = parse(readFileSync(file, "utf8")) as unknown;
  if (!isRecord(document)) throw new Error("Fix: config/dev-ports.yaml must be a mapping.");
  const portal = portNumber(document.portal, "portal");
  const webBase = portNumber(document.web_base, "web_base");
  const apiBase = portNumber(document.api_base, "api_base");
  const teams: Record<string, TeamPorts> = {};
  const listed = document.teams ?? {};
  if (!isRecord(listed)) throw new Error("Fix: config/dev-ports.yaml teams must be a mapping.");
  const used = new Set<number>([portal]);
  for (const [team, ports] of Object.entries(listed)) {
    if (!TEAM_NAME.test(team)) throw new Error("Fix: a team name in config/dev-ports.yaml is not allowed.");
    if (!isRecord(ports)) throw new Error(`Fix: config/dev-ports.yaml teams.${team} must be a mapping.`);
    const web = portNumber(ports.web, `teams.${team}.web`);
    const api = portNumber(ports.api, `teams.${team}.api`);
    if (used.has(web) || used.has(api) || web === api) {
      throw new Error(`Fix: ports for ${team} overlap another listener. Give web and api their own ports.`);
    }
    used.add(web);
    used.add(api);
    teams[team] = { web, api };
  }
  return { portal, webBase, apiBase, teams };
}

export function writeDevPorts(file: string, ports: DevPorts): void {
  const teams: Record<string, { web: number; api: number }> = {};
  for (const name of Object.keys(ports.teams).sort()) {
    const entry = ports.teams[name];
    if (entry === undefined) continue;
    teams[name] = { web: entry.web, api: entry.api };
  }
  writeFileSync(
    file,
    stringify({ portal: ports.portal, web_base: ports.webBase, api_base: ports.apiBase, teams }),
  );
}

function nextFree(start: number, used: ReadonlySet<number>): number {
  let port = start;
  while (used.has(port)) port += 1;
  if (port > 65535) throw new Error("Fix: no free port is left in config/dev-ports.yaml.");
  return port;
}

export function assignTeamPorts(ports: DevPorts, team: string): DevPorts {
  if (!TEAM_NAME.test(team)) throw new Error("Fix: the team name is not allowed.");
  const existing = ports.teams[team];
  if (existing !== undefined) return ports;
  const used = new Set<number>([ports.portal]);
  for (const entry of Object.values(ports.teams)) {
    used.add(entry.web);
    used.add(entry.api);
  }
  const web = nextFree(ports.webBase + 1, used);
  used.add(web);
  const api = nextFree(ports.apiBase + 1, used);
  return { ...ports, teams: { ...ports.teams, [team]: { web, api } } };
}

export function devPortsFile(root: string): string {
  return join(root, "config/dev-ports.yaml");
}

export function packagesFromApp(root: string): DevPackage[] {
  const apps = join(root, "apps");
  if (!existsSync(apps)) return [];
  const packages: DevPackage[] = [];
  for (const team of readdirSync(apps)) {
    if (!TEAM_NAME.test(team)) continue;
    for (const area of ["web", "api"] as const) {
      const cwd = join(apps, team, area);
      const pkgFile = join(cwd, "package.json");
      if (!existsSync(pkgFile)) continue;
      const pkg = JSON.parse(readFileSync(pkgFile, "utf8")) as { scripts?: Record<string, string> };
      const dev = pkg.scripts?.dev;
      packages.push({ team, area, hasDevScript: typeof dev === "string" && dev !== "", cwd });
    }
  }
  return packages;
}

export function spendCapFrom(configText: string): number | undefined {
  const document = parse(configText) as unknown;
  if (!isRecord(document) || !("run" in document)) return undefined;
  const run = document.run;
  if (!isRecord(run) || !("spend_cap_usd" in run)) return undefined;
  const cap = run.spend_cap_usd;
  if (typeof cap !== "number" || !Number.isFinite(cap) || cap <= 0) {
    throw new Error("Fix: run.spend_cap_usd must be a number greater than 0.");
  }
  return cap;
}

export function portalPort(configured: number, envPort: string | undefined): number {
  if (envPort === undefined || envPort === "") return configured;
  const port = Number(envPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Fix: PORT must be an integer from 1 to 65535.");
  }
  return port;
}

export function planDev(
  ports: DevPorts,
  packages: readonly DevPackage[],
  portal: { readonly cwd: string; readonly command: string; readonly args: readonly string[] },
): DevProcess[] {
  const processes: DevProcess[] = [
    { role: "portal", cwd: portal.cwd, command: portal.command, args: portal.args, port: ports.portal },
  ];
  for (const pkg of packages) {
    if (!pkg.hasDevScript) continue;
    const teamPorts = ports.teams[pkg.team];
    if (teamPorts === undefined) {
      throw new Error(`Fix: set teams.${pkg.team}.web and teams.${pkg.team}.api in config/dev-ports.yaml.`);
    }
    processes.push({
      role: pkg.area,
      team: pkg.team,
      cwd: pkg.cwd,
      command: "pnpm",
      args: ["run", "dev"],
      port: pkg.area === "web" ? teamPorts.web : teamPorts.api,
    });
  }
  return processes;
}

// A team dev script stays under this process, not under pnpm. pnpm prints
// ELIFECYCLE when its script dies from SIGTERM, including a clean stop.
// The dev command gets its own process group. Stop signals that group, waits
// briefly, then kills it, so a compiler cannot spawn a server after we exit.
export const devScriptParent =
  "const {spawn}=require('node:child_process');" +
  "const parts=(process.env.TRIO_DEV_SCRIPT??'').trim().split(/\\s+/).filter(Boolean);" +
  "const command=parts[0];" +
  "if(!command) process.exit(1);" +
  "const posix=process.platform!=='win32';" +
  "const child=spawn(command, parts.slice(1), {stdio:'inherit', detached:posix});" +
  "let stopping=false;" +
  "let finished=false;" +
  "const signalGroup=(signal)=>{" +
  " const pid=child.pid;" +
  " if(pid===undefined) return;" +
  " try { process.kill(posix?-pid:pid, signal); } catch { /* The group is already gone. */ }" +
  "};" +
  "const finish=()=>{ if(finished) return; finished=true; signalGroup('SIGKILL'); process.exit(0); };" +
  "const stop=()=>{ if(stopping) return; stopping=true; signalGroup('SIGTERM');" +
  " const timer=setTimeout(finish, 1000);" +
  " child.once('exit', ()=>{ clearTimeout(timer); finish(); });" +
  "};" +
  "process.on('SIGTERM', stop); process.on('SIGINT', stop);" +
  "child.on('exit', (code, signal)=>{ if(stopping) return; process.exit(signal===null ? (code??1) : 1); });";

export function startDev(processes: readonly DevProcess[], appRoot: string): Promise<number> {
  if (processes.length === 0) return Promise.resolve(1);
  const children = processes.map((proc) => startProcess(proc, appRoot));
  return new Promise((resolve) => {
    let settled = false;
    const stop = (code: number) => {
      if (settled) return;
      settled = true;
      let finished = false;
      const done = () => {
        if (finished || children.some(running)) return;
        finished = true;
        clearTimeout(timer);
        resolve(code);
      };
      const timer = setTimeout(() => {
        for (const child of children) {
          if (running(child)) child.kill("SIGTERM");
        }
        setTimeout(() => {
          if (finished) return;
          finished = true;
          resolve(code);
        }, 500);
      }, 5_000);
      for (const child of children) child.once("exit", done);
      for (const child of children) signalDevCommand(child);
      done();
    };
    process.once("SIGINT", () => stop(0));
    process.once("SIGTERM", () => stop(0));
    const portal = children[0];
    if (portal !== undefined) portal.once("exit", (code) => stop(code ?? 1));
  });
}

function startProcess(proc: DevProcess, appRoot: string): ChildProcess {
  const env = { ...process.env, PORT: String(proc.port), TRIO_APP_ROOT: appRoot };
  if (proc.role === "portal") {
    return spawn(proc.command, [...proc.args], { cwd: proc.cwd, env, stdio: "inherit" });
  }
  const path = [join(proc.cwd, "node_modules/.bin"), join(appRoot, "node_modules/.bin"), process.env.PATH ?? ""].join(delimiter);
  const script = devScript(proc.cwd);
  return spawn(process.execPath, ["-e", devScriptParent], {
    cwd: proc.cwd,
    env: { ...env, PATH: path, TRIO_DEV_SCRIPT: script },
    stdio: "inherit",
  });
}

function devScript(cwd: string): string {
  const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { scripts?: { dev?: string } };
  const script = pkg.scripts?.dev;
  if (script === undefined || script.trim() === "") throw new Error("Fix: the package has no dev script.");
  return script;
}

function running(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

// pnpm prints ELIFECYCLE when the signal hits pnpm or the shell it inserted.
// The dev server is the first process under that shell. Signaling the server lets pnpm exit 0.
export function signalDevCommand(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (!existsSync("/proc") || (!isShell(pid) && !isPnpm(pid))) {
    signal(pid);
    return;
  }
  const deadline = Date.now() + 2_000;
  let targets = commandPids(pid);
  while (targets.length === 0 && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    targets = commandPids(pid);
  }
  for (const target of targets) signal(target);
}

function signal(pid: number): void {
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // The process already exited.
  }
}

function commandPids(pid: number): number[] {
  const commands: number[] = [];
  const visit = (parent: number): void => {
    for (const child of childPids(parent)) {
      if (isShell(child) || isPnpm(child)) {
        visit(child);
        continue;
      }
      commands.push(child);
    }
  };
  visit(pid);
  return commands;
}

function childPids(pid: number): number[] {
  const found: number[] = [];
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (!/^[0-9]+$/.test(entry)) continue;
    const parent = statusValue(Number(entry), "PPid");
    if (parent === String(pid)) found.push(Number(entry));
  }
  return found;
}

function isShell(pid: number): boolean {
  const name = argv0(pid);
  return name === "sh" || name === "bash" || name === "dash";
}

function isPnpm(pid: number): boolean {
  const text = cmdline(pid).toString().replaceAll("\0", " ");
  return /(?:^|[\s/])pnpm(?:\.cjs|\.mjs|-native)?(?:\s|$)/.test(text);
}

function argv0(pid: number): string {
  const bytes = cmdline(pid);
  const end = bytes.indexOf(0);
  const file = bytes.subarray(0, end === -1 ? bytes.length : end).toString();
  const slash = Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\"));
  return file.slice(slash + 1);
}

function statusValue(pid: number, key: string): string {
  try {
    const text = readFileSync(`/proc/${pid}/status`, "utf8");
    const line = text.split("\n").find((entry) => entry.startsWith(`${key}:`));
    return line?.slice(key.length + 1).trim() ?? "";
  } catch {
    return "";
  }
}

function cmdline(pid: number): Buffer {
  try {
    return readFileSync(`/proc/${pid}/cmdline`);
  } catch {
    return Buffer.alloc(0);
  }
}

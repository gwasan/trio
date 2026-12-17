import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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
  if (typeof cap !== "number" || !Number.isFinite(cap) || cap < 0) {
    throw new Error("Fix: run.spend_cap_usd must be a non-negative number.");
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

export function startDev(processes: readonly DevProcess[], appRoot: string): Promise<number> {
  if (processes.length === 0) return Promise.resolve(1);
  const children = processes.map((proc) =>
    spawn(proc.command, [...proc.args], {
      cwd: proc.cwd,
      env: { ...process.env, PORT: String(proc.port), TRIO_APP_ROOT: appRoot },
      stdio: "inherit",
    }),
  );
  return new Promise((resolve) => {
    let settled = false;
    const stop = (code: number) => {
      if (settled) return;
      settled = true;
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      }
      resolve(code);
    };
    process.once("SIGINT", () => stop(0));
    process.once("SIGTERM", () => stop(0));
    const portal = children[0];
    if (portal !== undefined) portal.once("exit", (code) => stop(code ?? 1));
  });
}

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { parse } from "yaml";

import type { ConfiguredRoutine } from "./routines.ts";
import { assertCron } from "./routines.ts";
import { wireRuntime, type RuntimeWiring } from "./wire.ts";

export interface TrioConfig {
  agents: { chief_of_staff: { framework: string } };
  memory: { backend: string };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function findRoot(start: string): string {
  let dir = start;
  for (let hop = 0; hop < 12; hop += 1) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("Fix: the runtime could not find the trio config.");
}

/** Parses one trio YAML file. Callers pass a real path, not a built object. */
export function loadTrioConfig(file: string): TrioConfig {
  const document = parse(readFileSync(file, "utf8")) as unknown;
  if (!isRecord(document) || !isRecord(document.agents) || !isRecord(document.agents.chief_of_staff)) {
    throw new Error("Fix: config needs agents.chief_of_staff.");
  }
  const chief = document.agents.chief_of_staff;
  if (typeof chief.framework !== "string" || chief.framework === "") {
    throw new Error("Fix: agents.chief_of_staff.framework is missing.");
  }
  if (!isRecord(document.memory) || typeof document.memory.backend !== "string" || document.memory.backend === "") {
    throw new Error("Fix: memory.backend is missing.");
  }
  return {
    agents: { chief_of_staff: { framework: chief.framework } },
    memory: { backend: document.memory.backend },
  };
}

/** Parses a team routines file and rejects a cron field outside its range. */
export function loadTeamRoutines(file: string): ConfiguredRoutine[] {
  const document = parse(readFileSync(file, "utf8")) as unknown;
  if (!isRecord(document) || !Array.isArray(document.routines)) {
    throw new Error("Fix: routines.yaml needs a routines list.");
  }
  return document.routines.map((entry) => {
    if (!isRecord(entry) || typeof entry.name !== "string" || typeof entry.schedule !== "string" || typeof entry.says !== "string") {
      throw new Error("Fix: each routine needs a name, a schedule, and says.");
    }
    assertCron(entry.schedule);
    return { name: entry.name, schedule: entry.schedule, says: entry.says };
  });
}

/**
 * The runtime entry. It loads config/base.yaml through the loader and wires
 * the chief, the agent protocol, and memory from that file.
 */
export function startRuntime(start: string): RuntimeWiring {
  const root = findRoot(start);
  const base = join(root, "config/base.yaml");
  const installed = join(root, "node_modules/trio/config/base.yaml");
  const file = existsSync(base) ? base : installed;
  if (!existsSync(file)) throw new Error("Fix: the runtime could not find config/base.yaml.");
  return wireRuntime(loadTrioConfig(file));
}

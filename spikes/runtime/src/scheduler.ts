/**
 * Wakes a team when a routine is due.
 * Arms one timer for the soonest due time, then arms the one after that.
 * It does not poll and it does not call a model.
 * Node built-ins enter the runtime only through this file.
 */
import { spawn } from "node:child_process";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

export {
  appendFileSync,
  createHash,
  createHmac,
  createServer,
  DatabaseSync,
  existsSync,
  fileURLToPath,
  mkdirSync,
  path,
  randomUUID,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  timingSafeEqual,
  writeFileSync,
};

/**
 * Loads one configured provider module. This is the only dynamic import.
 * The path comes from configuration. It is not a package this runtime bundles.
 */
export async function importConfiguredModule(file: string): Promise<Record<string, unknown>> {
  const href = pathToFileURL(file).href;
  const load = new Function("href", "return import(href)") as (href: string) => Promise<Record<string, unknown>>;
  try {
    return await load(href);
  } catch (error) {
    const message = error instanceof Error ? error.message : "import failed";
    throw new Error(`Could not load provider module ${file}: ${message}`);
  }
}

/**
 * Runs a configured command. `trio check` is invoked through pnpm so the
 * repo bin is used. The child inherits the environment and adds any overlay.
 */
export function runProcess(
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
): Promise<{ code: number }> {
  return new Promise((resolve) => {
    const child = spawn(command, [...args], {
      env: { ...process.env, ...env },
      stdio: "inherit",
    });
    child.on("error", () => resolve({ code: 1 }));
    child.on("close", (code) => resolve({ code: code ?? 1 }));
  });
}

export function runCommand(
  line: string,
  options: { cwd?: string; env?: Readonly<Record<string, string>> } = {},
): Promise<{ code: number; out: string }> {
  const expanded = line === "trio check" ? "pnpm exec trio check" : line;
  const parts = expanded.split(" ").filter((part) => part !== "");
  const command = parts[0];
  if (!command) return Promise.resolve({ code: 1, out: "empty command" });
  return new Promise((resolve) => {
    const child = spawn(command, parts.slice(1), {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
    });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.on("error", (error) => resolve({ code: 1, out: `${out}${error.message}` }));
    child.on("close", (code) => resolve({ code: code ?? 1, out }));
  });
}
export type { AddressInfo, IncomingMessage, Server, ServerResponse };

export function envValue(name: string): string | undefined {
  const value = readAt<string | undefined>(process.env, name);
  if (value === undefined || value === "") return undefined;
  return value;
}

export function readAt<T>(value: object, key: string | number): T | undefined {
  return (value as Record<string | number, T | undefined>)[key];
}

export function writeAt(value: object, key: string, item: unknown): void {
  (value as Record<string, unknown>)[key] = item;
}

export interface ScheduledRoutine {
  name: string;
  team: string;
  dueAt: number;
  everyMs: number;
}

export interface TimerHandle {
  cancel(): void;
}

export type ScheduleFn = (callback: () => void, delayMs: number) => TimerHandle;

/** setTimeout stores the delay in a signed 32-bit integer. Anything larger becomes 1ms. */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

export function nodeSchedule(callback: () => void, delayMs: number): TimerHandle {
  if (!Number.isFinite(delayMs) || delayMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`Timer delay ${delayMs} exceeds ${MAX_TIMER_DELAY_MS} ms`);
  }
  const handle = setTimeout(callback, delayMs);
  return {
    cancel() {
      clearTimeout(handle);
    },
  };
}

export class DueScheduler {
  private handle: TimerHandle | undefined;
  private routines: ScheduledRoutine[] = [];
  private onDue: ((routine: ScheduledRoutine) => void) | undefined;

  constructor(private readonly schedule: ScheduleFn) {}

  arm(routines: ScheduledRoutine[], onDue: (routine: ScheduledRoutine) => void, now: number): void {
    this.routines = routines.map((routine) => ({ ...routine }));
    this.onDue = onDue;
    this.armNext(now);
  }

  stop(): void {
    this.handle?.cancel();
    this.handle = undefined;
  }

  private armNext(now: number): void {
    this.handle?.cancel();
    this.handle = undefined;
    const next = this.routines
      .filter((routine) => routine.dueAt >= now)
      .sort((left, right) => left.dueAt - right.dueAt)[0];
    if (!next || !this.onDue) return;
    const wait = Math.max(0, next.dueAt - now);
    const delay = Math.min(wait, MAX_TIMER_DELAY_MS);
    const due = next;
    const ready = wait <= MAX_TIMER_DELAY_MS;
    this.handle = this.schedule(() => {
      if (!ready) {
        this.armNext(now + delay);
        return;
      }
      this.onDue?.(due);
      due.dueAt += due.everyMs;
      this.armNext(due.dueAt - due.everyMs);
    }, delay);
  }
}

/** Reads one environment value. Other runtime files must not name `process`. */
export function runtimeEnv(name: string): string | undefined {
  return envValue(name);
}

/**
 * Wakes a team when a routine is due.
 * Arms one timer for the soonest due time, then arms the one after that.
 * It does not poll and it does not call a model.
 * Node built-ins enter the runtime only through this file.
 */
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

export {
  appendFileSync,
  createHash,
  createHmac,
  createServer,
  DatabaseSync,
  fileURLToPath,
  mkdirSync,
  path,
  randomUUID,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  timingSafeEqual,
  writeFileSync,
};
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

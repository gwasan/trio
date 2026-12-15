/**
 * Wakes a team when a routine is due.
 * Arms one timer for the soonest due time, then arms the one after that.
 * It does not poll and it does not call a model.
 */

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

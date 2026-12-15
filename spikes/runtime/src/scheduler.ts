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

export function nodeSchedule(callback: () => void, delayMs: number): TimerHandle {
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
    const delay = Math.max(0, next.dueAt - now);
    const due = next;
    this.handle = this.schedule(() => {
      this.onDue?.(due);
      due.dueAt += due.everyMs;
      this.armNext(due.dueAt - due.everyMs);
    }, delay);
  }
}

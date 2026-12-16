export interface ConfiguredRoutine {
  name: string;
  schedule: string;
  says: string;
}

const FIELD_LIMITS: readonly (readonly [number, number])[] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

function assertField(field: string, min: number, max: number): void {
  if (field === "") throw new Error("Fix: a cron field is empty.");
  for (const part of field.split(",")) {
    const [range, stepText] = part.split("/");
    if (range === undefined || range === "" || part.split("/").length > 2) {
      throw new Error(`Fix: cron field ${field} is outside ${min}-${max}.`);
    }
    if (stepText !== undefined) {
      const step = Number(stepText);
      if (!Number.isInteger(step) || step < 1) throw new Error(`Fix: cron field ${field} is outside ${min}-${max}.`);
    }
    if (range === "*") continue;
    const bounds = range.split("-");
    if (bounds.length > 2) throw new Error(`Fix: cron field ${field} is outside ${min}-${max}.`);
    for (const bound of bounds) {
      if (!/^\d+$/.test(bound)) throw new Error(`Fix: cron field ${field} is outside ${min}-${max}.`);
      const number = Number(bound);
      if (number < min || number > max) throw new Error(`Fix: cron field ${field} is outside ${min}-${max}.`);
    }
    if (bounds.length === 2 && Number(bounds[0]) > Number(bounds[1])) {
      throw new Error(`Fix: cron field ${field} is outside ${min}-${max}.`);
    }
  }
}

/** A routine problem that names the missing field and does not repeat the entry. */
export function routineSettingsError(entry: Record<string, unknown>): string | undefined {
  const name = entry.name;
  const schedule = entry.schedule;
  const says = entry.says;
  if (typeof name !== "string" || name.length === 0) return "Each routine needs a name";
  if (typeof schedule !== "string") return "A routine needs a cron schedule";
  try {
    assertCron(schedule);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Fix: a schedule is five cron fields: minute hour day month weekday.";
    if (message.includes(schedule) || message.includes(name)) {
      return "Fix: a schedule is five cron fields: minute hour day month weekday.";
    }
    return message;
  }
  if (typeof says !== "string" || says.trim() === "") return "A routine needs says";
  return undefined;
}

/** Rejects a five-field cron whose numbers fall outside the field, including `99 99 * * *`. */
export function assertCron(schedule: string): void {
  const parts = schedule.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error("Fix: a schedule is five cron fields: minute hour day month weekday.");
  parts.forEach((part, index) => {
    const limits = FIELD_LIMITS[index];
    if (limits === undefined) throw new Error("Fix: a schedule is five cron fields: minute hour day month weekday.");
    assertField(part, limits[0], limits[1]);
  });
}

/** The next UTC minute strictly after `afterMs` that the schedule matches. */
export function nextCron(schedule: string, afterMs: number): number {
  assertCron(schedule);
  const after = new Date(afterMs);
  let cursor = Date.UTC(
    after.getUTCFullYear(),
    after.getUTCMonth(),
    after.getUTCDate(),
    after.getUTCHours(),
    after.getUTCMinutes(),
  );
  if (cursor <= afterMs) cursor += 60_000;
  const limit = cursor + 366 * 24 * 60 * 60_000;
  for (; cursor <= limit; cursor += 60_000) {
    if (cronMatches(schedule, new Date(cursor))) return cursor;
  }
  throw new Error("Fix: the schedule never comes due.");
}

function fieldMatches(field: string, value: number, min: number, max: number): boolean {
  return field.split(",").some((part) => {
    const [range, stepText] = part.split("/");
    if (range === undefined || range === "") return false;
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) return false;
    let start = min;
    let end = max;
    if (range !== "*") {
      if (range.includes("-")) {
        const [from, to] = range.split("-");
        start = Number(from);
        end = Number(to);
      } else {
        start = Number(range);
        end = start;
      }
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || value < start || value > end) return false;
    return (value - start) % step === 0;
  });
}

/** Five-field cron in UTC. Day-of-month and day-of-week are OR when both are restricted. */
export function cronMatches(schedule: string, date: Date): boolean {
  assertCron(schedule);
  const parts = schedule.trim().split(/\s+/);
  const [minuteField, hourField, dayField, monthField, weekField] = parts;
  if (minuteField === undefined || hourField === undefined || dayField === undefined || monthField === undefined || weekField === undefined) {
    throw new Error("Fix: a schedule is five cron fields: minute hour day month weekday.");
  }
  const weekday = date.getUTCDay();
  const dayMatch = fieldMatches(dayField, date.getUTCDate(), 1, 31);
  const weekMatch = fieldMatches(weekField, weekday, 0, 6) || (weekday === 0 && fieldMatches(weekField, 7, 0, 7));
  const dayRestricted = dayField !== "*";
  const weekRestricted = weekField !== "*";
  const dayOk = dayRestricted && weekRestricted ? dayMatch || weekMatch : dayRestricted ? dayMatch : weekRestricted ? weekMatch : true;
  return (
    fieldMatches(minuteField, date.getUTCMinutes(), 0, 59) &&
    fieldMatches(hourField, date.getUTCHours(), 0, 23) &&
    fieldMatches(monthField, date.getUTCMonth() + 1, 1, 12) &&
    dayOk
  );
}

export function dueRoutines(routines: readonly ConfiguredRoutine[], date: Date): ConfiguredRoutine[] {
  return routines.filter((routine) => cronMatches(routine.schedule, date));
}

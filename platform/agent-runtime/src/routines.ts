export interface ConfiguredRoutine {
  name: string;
  schedule: string;
  says: string;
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
  const parts = schedule.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error("Fix: a schedule is five cron fields: minute hour day month weekday.");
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

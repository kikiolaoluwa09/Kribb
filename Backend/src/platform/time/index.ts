/** All business time comes from an injected Clock. Stored in UTC, shown in Africa/Lagos. */
export interface Clock { now(): Date }
export const systemClock: Clock = { now: () => new Date() };

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Lagos is UTC+1 all year and has no daylight saving. */
const LAGOS_OFFSET = HOUR;

export const addMs = (at: Date, ms: number): Date => new Date(at.getTime() + ms);
export const addMinutes = (at: Date, n: number): Date => addMs(at, n * 60_000);
export const addHours = (at: Date, n: number): Date => addMs(at, n * HOUR);
export const addDays = (at: Date, n: number): Date => addMs(at, n * DAY);

/** The calendar date in Lagos, as YYYY-MM-DD. */
export const lagosDate = (at: Date): string => addMs(at, LAGOS_OFFSET).toISOString().slice(0, 10);

/** The instant of `time` (HH:MM) in Lagos, `days` after `date`. G-32: day n is move_in_on + n. */
export const lagosDayAt = (date: string, days = 0, time = '00:00'): Date => {
  const midnight = new Date(`${date}T${time}:00.000Z`);
  if (Number.isNaN(midnight.getTime()) || midnight.toISOString().slice(0, 16) !== `${date}T${time}`) {
    throw new RangeError('expected YYYY-MM-DD and HH:MM');
  }
  return addMs(midnight, days * DAY - LAGOS_OFFSET);
};

const parts = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Africa/Lagos', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
/** "Fri 18 Dec, 17:00" */
export const displayLagos = (at: Date): string => {
  const p = Object.fromEntries(parts.formatToParts(at).map((x) => [x.type, x.value]));
  return `${p['weekday']} ${p['day']} ${p['month']?.slice(0, 3)}, ${p['hour']}:${p['minute']}`;
};
/** "1 Jan" */
export const displayLagosDay = (date: string): string => {
  const p = Object.fromEntries(parts.formatToParts(lagosDayAt(date)).map((x) => [x.type, x.value]));
  return `${p['day']} ${p['month']?.slice(0, 3)}`;
};
export const deadline = (at: Date): { at: string; display_lagos: string } => ({ at: at.toISOString(), display_lagos: displayLagos(at) });

/** `case` skips Saturdays, Sundays and holidays. `support` skips Sundays and holidays (A9). */
export type WorkingCalendar = 'case' | 'support';

export const isWorkingDay = (date: string, calendar: WorkingCalendar, holidays: ReadonlySet<string>): boolean => {
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  return weekday !== 0 && !(calendar === 'case' && weekday === 6) && !holidays.has(date);
};
/** The same Lagos time of day, `n` working days later. Day 1 is the first working day after `from`. */
export const addWorkingDays = (from: Date, n: number, calendar: WorkingCalendar, holidays: ReadonlySet<string>): Date => {
  if (!Number.isInteger(n) || n < 0) throw new RangeError('working days must be a non-negative integer');
  let at = from;
  for (let left = n; left > 0; ) {
    at = addDays(at, 1);
    if (isWorkingDay(lagosDate(at), calendar, holidays)) left--;
  }
  return at;
};

export interface SystemWindow { startsAt: Date; plannedUntil: Date | null; endedAt: Date | null }

/**
 * E23: pushes a deadline back by the length of every system window that overlapped it.
 * Without `from`, a window counts if it covers the deadline itself. With `from` (when the period
 * began), a window anywhere in the period counts, for the part inside it. A window still open counts up
 * to its planned end, or to now once it overruns.
 */
export const extendDeadline = (at: Date, windows: readonly SystemWindow[], now: Date, from?: Date): Date => {
  let due = at.getTime();
  let coveredTo = from?.getTime() ?? -Infinity; // overlapping windows are not counted twice
  for (const w of [...windows].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime())) {
    const end = (w.endedAt ?? new Date(Math.max(now.getTime(), w.plannedUntil?.getTime() ?? 0))).getTime();
    const start = Math.max(w.startsAt.getTime(), coveredTo);
    if (start > due || end <= start || (!from && end <= due)) continue;
    due += end - start;
    coveredTo = end;
  }
  return new Date(due);
};

import { addDays, addMinutes, lagosDate, lagosDayAt } from '../../platform/time/index.js';

export interface SlotRules { grid_minutes: number; duration_minutes: number; min_notice_minutes: number; max_days_ahead: number }
export interface Calendar { hours: { weekday: number; opens: string; closes: string }[]; gapMinutes: number; busy: { startsAt: Date; endsAt: Date }[]; rules: SlotRules; now: Date }

const minutesOf = (time: string): number => { const [h, m] = time.split(':').map(Number); return h! * 60 + m!; };
const weekdayOf = (date: string): number => lagosDayAt(date, 0, '12:00').getUTCDay();

/** The gap is kept on both sides of every other visit. */
export const clashes = (start: Date, end: Date, c: Pick<Calendar, 'busy' | 'gapMinutes'>): boolean =>
  c.busy.some((b) => start < addMinutes(b.endsAt, c.gapMinutes) && addMinutes(end, c.gapMinutes) > b.startsAt);

/** The start times one person could still show a home on a Lagos day. */
export const slotsOn = (date: string, c: Calendar): Date[] => {
  const { grid_minutes: grid, duration_minutes: length } = c.rules;
  if (date > lagosDate(addDays(c.now, c.rules.max_days_ahead))) return [];
  const earliest = addMinutes(c.now, c.rules.min_notice_minutes);
  const midnight = lagosDayAt(date);
  const starts = new Set<number>();
  for (const h of c.hours.filter((x) => x.weekday === weekdayOf(date))) {
    for (let m = Math.ceil(minutesOf(h.opens) / grid) * grid; m + length <= minutesOf(h.closes); m += grid) starts.add(m);
  }
  return [...starts].sort((a, b) => a - b).map((m) => addMinutes(midnight, m)).filter((start) => start >= earliest && !clashes(start, addMinutes(start, length), c));
};
export const slotsBetween = (from: string, to: string, c: Calendar): Date[] => {
  const all: Date[] = [];
  for (let day = from; day <= to; day = lagosDate(lagosDayAt(day, 1))) all.push(...slotsOn(day, c));
  return all;
};
export const isFree = (start: Date, c: Calendar): boolean => slotsOn(lagosDate(start), c).some((s) => s.getTime() === start.getTime());
/** E18: the first few from the time that was asked for, then on to the last day that can be booked. */
export const nextSlots = (from: Date, c: Calendar, count = 5): Date[] => {
  const found: Date[] = [];
  const start = from > c.now ? from : c.now;
  for (let i = 0; i <= c.rules.max_days_ahead && found.length < count; i++) found.push(...slotsOn(lagosDate(addDays(start, i)), c).filter((s) => s >= start));
  return found.slice(0, count);
};
export const nearestSlots = (near: Date, c: Calendar, count = 6): Date[] => {
  const away = (s: Date) => Math.abs(s.getTime() - near.getTime());
  return slotsBetween(lagosDate(addDays(near, -7)), lagosDate(addDays(near, 7)), c).sort((a, b) => away(a) - away(b) || a.getTime() - b.getTime()).slice(0, count).sort((a, b) => a.getTime() - b.getTime());
};

/** A18, G-95: 18:00 the day before, or two hours from now when that is too close or already gone. */
export const replyBy = (start: Date, now: Date, lateMinutes: number): Date => {
  const evening = lagosDayAt(lagosDate(start), -1, '18:00');
  const soonest = addMinutes(now, lateMinutes);
  return evening >= soonest ? evening : soonest;
};

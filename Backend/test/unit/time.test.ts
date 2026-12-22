import { describe, expect, it } from 'vitest';
import { addWorkingDays, deadline, displayLagosDay, extendDeadline, isWorkingDay, lagosDate, lagosDayAt, type SystemWindow } from '../../src/platform/time/index.js';

const holidays = new Set(['2026-12-25']);
const at = (s: string) => new Date(s);

describe('Lagos time', () => {
  it('shows deadlines in Lagos time', () => {
    expect(deadline(at('2026-12-18T16:00:00Z'))).toEqual({ at: '2026-12-18T16:00:00.000Z', display_lagos: 'Fri 18 Dec, 17:00' });
    expect(deadline(at('2026-09-05T23:30:00Z')).display_lagos).toBe('Sun 6 Sep, 00:30');
    expect(displayLagosDay('2027-01-01')).toBe('1 Jan');
  });
  it('changes day at 23:00 UTC', () => {
    expect(lagosDate(at('2026-12-31T22:59:59Z'))).toBe('2026-12-31');
    expect(lagosDate(at('2026-12-31T23:00:00Z'))).toBe('2027-01-01');
  });
  it('counts day n from the move-in date', () => {
    expect(lagosDayAt('2026-12-30', 4, '09:00').toISOString()).toBe('2027-01-03T08:00:00.000Z');
    expect(() => lagosDayAt('2026-02-30')).toThrow(RangeError);
    expect(() => lagosDayAt('30/12/2026')).toThrow(RangeError);
  });
});

describe('working days', () => {
  it('skips the weekend and holidays on the case calendar', () => {
    // Thu 24 Dec + 2: Fri is Christmas, then the weekend, so Mon and Tue.
    expect(addWorkingDays(at('2026-12-24T10:00:00Z'), 2, 'case', holidays).toISOString()).toBe('2026-12-29T10:00:00.000Z');
  });
  it('counts Saturdays on the support calendar', () => {
    expect(addWorkingDays(at('2026-12-24T10:00:00Z'), 2, 'support', holidays).toISOString()).toBe('2026-12-28T10:00:00.000Z');
    expect(isWorkingDay('2026-12-26', 'support', holidays)).toBe(true);
    expect(isWorkingDay('2026-12-26', 'case', holidays)).toBe(false);
  });
  it('decides the weekday in Lagos, not UTC', () => {
    // 23:30 UTC on Thursday is already Friday in Lagos, so the next working day is Monday.
    expect(addWorkingDays(at('2026-12-10T23:30:00Z'), 1, 'case', holidays).toISOString()).toBe('2026-12-13T23:30:00.000Z');
    expect(addWorkingDays(at('2026-12-10T10:00:00Z'), 0, 'case', holidays).toISOString()).toBe('2026-12-10T10:00:00.000Z');
    expect(() => addWorkingDays(at('2026-12-10T10:00:00Z'), -1, 'case', holidays)).toThrow(RangeError);
  });
});

describe('[E23] deadlines during system windows', () => {
  const w = (startsAt: string, endedAt: string | null, plannedUntil: string | null = null): SystemWindow =>
    ({ startsAt: at(startsAt), endedAt: endedAt ? at(endedAt) : null, plannedUntil: plannedUntil ? at(plannedUntil) : null });
  const due = at('2026-12-14T12:00:00Z');
  const now = at('2026-12-14T18:00:00Z');
  const extended = (windows: SystemWindow[], from?: string) => extendDeadline(due, windows, now, from ? at(from) : undefined).toISOString().slice(11, 16);

  it('adds the length of a window that covered the deadline', () => expect(extended([w('2026-12-14T11:00:00Z', '2026-12-14T13:30:00Z')])).toBe('14:30'));
  it('leaves other deadlines alone', () => {
    expect(extended([])).toBe('12:00');
    expect(extended([w('2026-12-14T08:00:00Z', '2026-12-14T09:00:00Z')])).toBe('12:00');
    expect(extended([w('2026-12-14T13:00:00Z', '2026-12-14T14:00:00Z')])).toBe('12:00');
  });
  it('counts a window anywhere in the period when the start is known', () => {
    expect(extended([w('2026-12-14T08:00:00Z', '2026-12-14T09:00:00Z')], '2026-12-14T06:00:00Z')).toBe('13:00');
    expect(extended([w('2026-12-14T08:00:00Z', '2026-12-14T09:00:00Z')], '2026-12-14T08:30:00Z')).toBe('12:30');
  });
  it('does not count overlapping windows twice', () =>
    expect(extended([w('2026-12-14T08:00:00Z', '2026-12-14T10:00:00Z'), w('2026-12-14T09:00:00Z', '2026-12-14T11:00:00Z')], '2026-12-14T06:00:00Z')).toBe('15:00'));
  it('carries on into a window the extension runs into', () =>
    expect(extended([w('2026-12-14T11:00:00Z', '2026-12-14T13:00:00Z'), w('2026-12-14T13:30:00Z', '2026-12-14T14:30:00Z')])).toBe('15:00'));
  it('never lets a deadline pass while a window is still open', () => {
    expect(extended([w('2026-12-14T11:00:00Z', null, '2026-12-14T13:00:00Z')])).toBe('19:00'); // overran: counts up to now
    expect(extended([w('2026-12-14T11:00:00Z', null, '2026-12-14T20:00:00Z')])).toBe('21:00');
  });
});

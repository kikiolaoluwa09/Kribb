import { describe, expect, it } from 'vitest';
import { nearestSlots, nextSlots, replyBy, slotsOn, type Calendar } from '../../src/modules/deal-room/slots.js';

const now = new Date('2026-12-14T09:00:00Z'); // Monday, 10:00 in Lagos
const base: Calendar = { now, gapMinutes: 30, busy: [], hours: [{ weekday: 1, opens: '09:00', closes: '14:00' }, { weekday: 2, opens: '09:10', closes: '11:00' }], rules: { grid_minutes: 15, duration_minutes: 30, min_notice_minutes: 120, max_days_ahead: 60 } };
const lagos = (all: Date[]) => all.map((d) => new Date(d.getTime() + 3_600_000).toISOString().slice(11, 16));

describe('[R22][FR-10.2] free times', () => {
  it('sit on the 15-minute grid, inside the hours, two hours ahead', () => {
    expect(lagos(slotsOn('2026-12-14', base))).toEqual(['12:00', '12:15', '12:30', '12:45', '13:00', '13:15', '13:30']);
    expect(lagos(slotsOn('2026-12-15', base))).toEqual(['09:15', '09:30', '09:45', '10:00', '10:15', '10:30']);
    expect(slotsOn('2026-12-16', base)).toEqual([]);
    expect(slotsOn('2027-02-15', base)).toEqual([]); // a Monday, but too far ahead
  });
  it('keep the gap before and after every other visit', () => {
    const busy = [{ startsAt: new Date('2026-12-21T10:00:00Z'), endsAt: new Date('2026-12-21T10:30:00Z') }]; // 11:00 to 11:30
    const free = lagos(slotsOn('2026-12-21', { ...base, busy }));
    expect(free).toContain('10:00');
    expect(free).not.toContain('10:15');
    expect(free).not.toContain('11:45');
    expect(free).toContain('12:00');
  });
  it('[E18] suggests the next ones from the time asked for, and the nearest to a moment', () => {
    expect(nextSlots(new Date('2026-12-14T12:15:00Z'), base, 3).map((d) => d.toISOString())).toEqual(['2026-12-14T12:15:00.000Z', '2026-12-14T12:30:00.000Z', '2026-12-15T08:15:00.000Z']);
    expect(nextSlots(now, { ...base, hours: [] })).toEqual([]);
    expect(lagos(nearestSlots(new Date('2026-12-15T09:00:00Z'), base, 3))).toEqual(['09:45', '10:00', '10:15']);
  });
  it('[A18][FR-10.2] the answer is due at 18:00 the day before, or in two hours', () => {
    expect(replyBy(new Date('2026-12-16T10:00:00Z'), now, 120).toISOString()).toBe('2026-12-15T17:00:00.000Z');
    expect(replyBy(new Date('2026-12-14T12:00:00Z'), now, 120).toISOString()).toBe('2026-12-14T11:00:00.000Z');
    expect(replyBy(new Date('2026-12-15T10:00:00Z'), new Date('2026-12-14T16:00:00Z'), 120).toISOString()).toBe('2026-12-14T18:00:00.000Z');
  });
});

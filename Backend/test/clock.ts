import type { Clock } from '../src/platform/time/index.js';

export class TestClock implements Clock {
  constructor(private current = new Date('2026-12-14T09:00:00Z')) {} // a Monday, 10:00 in Lagos
  now(): Date { return new Date(this.current); }
  set(at: Date | string): void { this.current = new Date(at); }
  advance(ms: number): void { this.current = new Date(this.current.getTime() + ms); }
}
export const HOURS = 3_600_000;
export const DAYS = 24 * HOURS;

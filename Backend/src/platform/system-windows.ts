import { gte, isNull, lte, or } from 'drizzle-orm';
import type { Tx } from '../contracts/index.js';
import { schema, type Db } from './db/index.js';
import { extendDeadline, type Clock } from './time/index.js';

export type SystemStatus = 'ok' | 'degraded' | 'payments_paused' | 'maintenance' | 'read_only';
export interface SystemState { status: SystemStatus; until: Date | null }
const SEVERITY: SystemStatus[] = ['ok', 'degraded', 'payments_paused', 'read_only', 'maintenance'];

export interface SystemWindows {
  current(): Promise<SystemState>;
  /** E23. Every deadline check goes through this. See extendDeadline() for what `from` changes. */
  effectiveDeadline(at: Date, opts?: { from?: Date; tx?: Tx }): Promise<Date>;
}

export const createSystemWindows = (db: Db, clock: Clock): SystemWindows => ({
  async current() {
    const now = clock.now();
    const open = await db.primary.select().from(schema.systemWindows)
      .where(or(isNull(schema.systemWindows.endedAt), gte(schema.systemWindows.endedAt, now)));
    return open.filter((w) => w.startsAt <= now && (!w.endedAt || w.endedAt > now))
      .map((w): SystemState => ({ status: w.status as SystemStatus, until: w.plannedUntil }))
      .reduce<SystemState>((worst, w) => (SEVERITY.indexOf(w.status) > SEVERITY.indexOf(worst.status) ? w : worst), { status: 'ok', until: null });
  },
  async effectiveDeadline(at, opts = {}) {
    // Windows that open after now are plans, not outages yet.
    const windows = await db.on(opts.tx).select().from(schema.systemWindows).where(lte(schema.systemWindows.startsAt, clock.now()));
    return extendDeadline(at, windows, clock.now(), opts.from);
  },
});

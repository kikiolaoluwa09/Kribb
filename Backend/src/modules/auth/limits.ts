import { and, eq } from 'drizzle-orm';
import type { Tx } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { q, schema } from '../../platform/db/index.js';
import { fail, type AppError } from '../../platform/errors/index.js';
import { addMinutes } from '../../platform/time/index.js';

export type LimitPurpose = 'sign_in' | 'number_change' | 'step_up' | 'staff_password' | 'staff_totp';
const MAX_FAILURES = 5;
const WINDOW_MINUTES = 30;
const PAUSE_MINUTES = 30;
const t = schema.signInLimits;

/** Five failures in 30 minutes pause that number (or staff account) for 30 minutes, for that purpose only. */
export const createLimits = (ctx: Pick<AppContext, 'clock' | 'telemetry'>) => {
  const mine = (subject: Buffer, purpose: LimitPurpose) => and(eq(t.subjectHash, subject), eq(t.purpose, purpose));
  const paused = (until: Date) => fail('SIGN_IN_PAUSED', { retry_at: until.toISOString() });
  return {
    /** Throws while paused. Takes the row lock, so guesses made at the same moment are counted one after another. */
    async enter(tx: Tx, subject: Buffer, purpose: LimitPurpose): Promise<void> {
      await q(tx).insert(t).values({ subjectHash: subject, purpose }).onConflictDoNothing();
      const [row] = await q(tx).select().from(t).where(mine(subject, purpose)).for('update');
      if (row?.pausedUntil && row.pausedUntil > ctx.clock.now()) throw paused(row.pausedUntil);
    },
    /** Reads without locking, for asking whether to send a code. */
    async check(tx: Tx, subject: Buffer, purpose: LimitPurpose): Promise<void> {
      const [row] = await q(tx).select().from(t).where(mine(subject, purpose));
      if (row?.pausedUntil && row.pausedUntil > ctx.clock.now()) throw paused(row.pausedUntil);
    },
    /** Call after enter(). Returns the pause if this failure started one. The caller must let the transaction commit. */
    async failed(tx: Tx, subject: Buffer, purpose: LimitPurpose): Promise<AppError | null> {
      const now = ctx.clock.now();
      const [row] = await q(tx).select().from(t).where(mine(subject, purpose));
      const recent = [...(row?.failedAt ?? []).filter((at) => at > addMinutes(now, -WINDOW_MINUTES)), now];
      const until = recent.length >= MAX_FAILURES ? addMinutes(now, PAUSE_MINUTES) : null;
      await q(tx).update(t).set({ failedAt: until ? [] : recent, pausedUntil: until }).where(mine(subject, purpose));
      if (!until) return null;
      ctx.telemetry.auth.inc({ event: `${purpose}_paused` });
      return paused(until);
    },
    async succeeded(tx: Tx, subject: Buffer, purpose: LimitPurpose): Promise<void> {
      await q(tx).delete(t).where(mine(subject, purpose));
    },
  };
};
export type Limits = ReturnType<typeof createLimits>;

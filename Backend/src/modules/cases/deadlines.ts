import { and, eq, exists, inArray, isNotNull, isNull, lte, ne, or, sql } from 'drizzle-orm';
import type { Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { schema } from '../../platform/db/index.js';
import { addHours } from '../../platform/time/index.js';
import type { CaseClock } from './case-clock.js';
import { UNDECIDED, isUndecided, system, type Store } from './store.js';

const { cases: c, caseDecisions: d, evidenceRequests: er } = schema;
const WARN_HOURS = 24;
const BATCH = 500;

/** cases.deadlines. Moves cases along and warns people. It never decides one, and never moves money (R4). */
export const createDeadlines = (ctx: AppContext, { store, clock }: { store: Store; clock: CaseClock }) => {
  const db = ctx.db.primary;
  const actor = system('cases.deadlines');
  const each = async (ids: { id: Uuid }[], work: (id: Uuid) => Promise<void>): Promise<void> => {
    for (const { id } of ids) await work(id).catch((e: unknown) => { ctx.logger.error('a case deadline failed', { case_id: id, error_name: e instanceof Error ? e.name : typeof e }); store.count('deadline_failed', 'any'); });
  };

  /** Reply windows and evidence requests that ran out. */
  const settleDue = async (now: Date): Promise<void> => {
    const ranOut = exists(db.select({ one: sql`1` }).from(er).where(and(eq(er.caseId, c.id), isNull(er.answeredAt), isNull(er.lapsedAt), lte(er.dueAt, now))));
    await each(await db.select({ id: c.id }).from(c).where(or(and(eq(c.status, 'awaiting_reply'), lte(c.replyDue, now)), and(eq(c.status, 'evidence_requested'), ranOut))).orderBy(c.decideBy).limit(BATCH),
      (id) => ctx.db.tx(async (tx) => { await clock.settle(tx, (await store.lock(tx, id)).row); }));
  };
  /** The time to ask for a review has passed and nobody did. A decision still on hold keeps its case open. */
  const closeDecided = async (now: Date): Promise<void> => {
    await each(await db.select({ id: c.id }).from(c).where(and(eq(c.status, 'decided'), lte(c.reviewUntil, now))).orderBy(c.reviewUntil).limit(BATCH), (id) => ctx.db.tx(async (tx) => {
      const { row } = await store.lock(tx, id);
      if (row.status !== 'decided' || now < (await ctx.windows.effectiveDeadline(row.reviewUntil!, { from: row.decidedAt!, tx }))) return;
      if ((await store.standing(id, 'decision', tx))?.carriedOutAt == null) return;
      await store.set(tx, id, { status: 'closed', closedAt: now, closeReason: 'review_window_passed' });
      await store.audit(tx, actor, 'closed', row, { before: { status: 'decided' }, after: { status: 'closed' }, reason: 'review_window_passed' });
      store.count('closed', row.kind);
    }));
  };
  /** Once per deadline, a day before it. Not while the clock is stopped. */
  const warn = async (now: Date): Promise<void> => {
    await each(await db.select({ id: c.id }).from(c).where(and(inArray(c.status, [...UNDECIDED, 'review_requested']), isNull(c.warnedAt), isNull(c.clockPausedAt), lte(c.decideBy, addHours(now, WARN_HOURS)))).orderBy(c.decideBy).limit(BATCH), (id) => ctx.db.tx(async (tx) => {
      const { row } = await store.lock(tx, id);
      if (row.warnedAt || row.clockPausedAt || (!isUndecided(row) && row.status !== 'review_requested')) return;
      await store.set(tx, id, { warnedAt: now });
      await ctx.emit(tx, { type: 'case.decide_by_near', aggregate: 'case', aggregateId: id, dealId: row.dealId, payload: { case_id: id, assignee_id: row.assigneeId, decide_by: row.decideBy!.toISOString() } });
      store.count('decide_by_near', row.kind);
    }));
  };
  const measure = async (now: Date): Promise<void> => {
    const count = async (rows: Promise<{ n: number }[]>) => (await rows)[0]!.n;
    const n = sql<number>`count(*)::int`;
    const { casesOverdue, decisionsWaiting } = ctx.telemetry;
    casesOverdue.set(await count(db.select({ n }).from(c).where(and(inArray(c.status, [...UNDECIDED, 'review_requested']), isNull(c.clockPausedAt), lte(c.decideBy, now)))));
    decisionsWaiting.set({ for: 'second_approval' }, await count(db.select({ n }).from(d).where(eq(d.approvalStatus, 'pending'))));
    decisionsWaiting.set({ for: 'carrying_out' }, await count(db.select({ n }).from(d).where(and(ne(d.approvalStatus, 'rejected'), isNotNull(d.holdUntil), lte(d.holdUntil, now), isNull(d.carriedOutAt), isNull(d.supersededAt)))));
  };
  return async (): Promise<void> => {
    const now = ctx.clock.now();
    await settleDue(now);
    await closeDecided(now);
    await warn(now);
    await measure(now);
  };
};

import { and, eq, inArray, lte } from 'drizzle-orm';
import type { Actor, DealView, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { q, schema } from '../../platform/db/index.js';
import { fail } from '../../platform/errors/index.js';
import { newId } from '../../platform/ids.js';
import { addWorkingDays } from '../../platform/time/index.js';
import { ACCOUNTS, type Ledger } from './ledger.js';
import type { Refunds } from './refunds.js';
import { system, type Store, type User } from './store.js';

const { dealCancellations: c, holidays } = schema;
export type Cancellation = typeof c.$inferSelect;

/** Calling a paid deal off before the move-in date (G-04). */
export const createCancellations = (ctx: AppContext, s: { store: Store; ledger: Ledger; refunds: Refunds }) => {
  const { store, ledger, refunds } = s;
  const set = async (tx: Tx, id: Uuid, fields: Partial<typeof c.$inferInsert>): Promise<Cancellation> => (await q(tx).update(c).set(fields).where(eq(c.id, id)).returning())[0]!;
  const audit = (tx: Tx, actor: Actor, action: string, row: Cancellation, reason?: string | null) =>
    ctx.audit(tx, { actor, action: `cancellation.${action}`, entity: { type: 'cancellation', id: row.id }, after: { status: row.status, case_id: row.caseId }, evidence: { deal_id: row.dealId }, ...(reason ? { reason } : {}) });
  const refundAll = async (tx: Tx, row: Cancellation, actor: User): Promise<void> => {
    await refunds.requestRefund({ dealId: row.dealId, amount: await ledger.balance(ACCOUNTS.held(row.dealId), tx), source: { kind: 'cancellation', cancellationId: row.id }, actor, reason: 'cancelled_before_move_in' }, tx);
  };

  /** T17. A landlord who asks is backing out, so the renter gets everything back at once. A renter who asks needs the landlord's yes. */
  const request = async (tx: Tx, actor: User, dealId: Uuid, reason: string): Promise<Cancellation> => {
    const deal = await store.lockDeal(tx, dealId);
    await store.authorize(actor, 'cancellation.request', deal, { tx });
    await ctx.transitionDeal(tx, { dealId, event: 'cancellation_requested', actor });
    const now = ctx.clock.now();
    const backingOut = actor.role === 'landlord';
    const answerBy = backingOut ? null : addWorkingDays(now, await ctx.config.getConfig('cancellation.answer_working_days', now), 'case', new Set((await q(tx).select({ day: holidays.day }).from(holidays)).map((h) => h.day)));
    const [row] = await q(tx).insert(c).values({ id: newId(), dealId, requestedBy: actor.id, requestedRole: actor.role, reason, status: backingOut ? 'agreed' : 'pending', createdAt: now, answerBy, ...(backingOut ? { resolvedAt: now } : {}) }).returning();
    await audit(tx, actor, 'requested', row!, reason);
    await store.say(tx, dealId, 'cancellation_requested', { by: actor.role });
    await ctx.emit(tx, { type: 'cancellation.requested', aggregate: 'cancellation', aggregateId: row!.id, dealId, audience: [backingOut ? deal.renterId : deal.landlordId], payload: { deal_id: dealId, request_id: row!.id, by: actor.role as 'renter' } });
    ctx.telemetry.settlements.inc({ event: 'cancellation_requested' });
    if (backingOut) await refundAll(tx, row!, actor);
    return row!;
  };
  const pending = async (tx: Tx, actor: User, dealId: Uuid, id: Uuid): Promise<{ deal: DealView; row: Cancellation }> => {
    const deal = await store.lockDeal(tx, dealId);
    await store.authorize(actor, 'cancellation.answer', deal, { tx });
    const [row] = await q(tx).select().from(c).where(and(eq(c.id, id), eq(c.dealId, dealId))).for('update');
    if (!row) throw fail('NOT_FOUND');
    if (row.status !== 'pending') throw fail('STATE_CHANGED', { status: row.status });
    return { deal, row };
  };
  const answered = async (tx: Tx, deal: DealView, row: Cancellation, answer: 'agreed' | 'case_opened'): Promise<void> => {
    await store.say(tx, deal.id, `cancellation_${answer}`);
    await ctx.emit(tx, { type: 'cancellation.answered', aggregate: 'cancellation', aggregateId: row.id, dealId: deal.id, audience: [deal.renterId, deal.landlordId], payload: { deal_id: deal.id, request_id: row.id, answer } });
    ctx.telemetry.settlements.inc({ event: `cancellation_${answer}` });
  };
  /** T20. */
  const agree = async (tx: Tx, actor: User, dealId: Uuid, id: Uuid): Promise<Cancellation> => {
    const { deal } = await pending(tx, actor, dealId, id);
    const row = await set(tx, id, { status: 'agreed', resolvedAt: ctx.clock.now() });
    await audit(tx, actor, 'agreed', row);
    await refundAll(tx, row, actor);
    await answered(tx, deal, row, 'agreed');
    return row;
  };
  /** The money stays held until staff decide: T20 for a refund, T29 if they don't uphold the request. */
  const toCase = async (tx: Tx, deal: DealView, id: Uuid, by: Actor, why: 'declined' | 'not_answered'): Promise<Cancellation> => {
    const caseId = await ctx.ports.cases.open({ kind: 'cancellation', dealId: deal.id, raisedBy: by, note: why === 'declined' ? 'The landlord declined the cancellation.' : 'The landlord did not answer the cancellation in time.' }, tx);
    const row = await set(tx, id, { status: 'case_opened', caseId });
    await audit(tx, by, why, row);
    await answered(tx, deal, row, 'case_opened');
    return row;
  };
  const decline = async (tx: Tx, actor: User, dealId: Uuid, id: Uuid): Promise<Cancellation> => toCase(tx, (await pending(tx, actor, dealId, id)).deal, id, actor, 'declined');

  /** cancellations.escalate. */
  const escalateOverdue = async (): Promise<void> => {
    const now = ctx.clock.now();
    for (const { id, dealId } of await ctx.db.primary.select({ id: c.id, dealId: c.dealId }).from(c).where(and(eq(c.status, 'pending'), lte(c.answerBy, now))).limit(500)) {
      try {
        await ctx.db.tx(async (tx) => {
          const deal = await store.lockDeal(tx, dealId);
          const [row] = await q(tx).select().from(c).where(eq(c.id, id)).for('update');
          if (row!.status !== 'pending' || now < (await ctx.windows.effectiveDeadline(row!.answerBy!, { from: row!.createdAt, tx }))) return;
          await toCase(tx, deal, id, system('cancellations.escalate'), 'not_answered');
        });
      } catch (e) {
        ctx.logger.error('a cancellation could not become a case', { deal_id: dealId, error_name: e instanceof Error ? e.name : typeof e });
        store.alert('cancellation_case_failed', { dealId });
      }
    }
  };
  /** After T29. */
  const notUpheld = async (dealId: Uuid): Promise<void> => { await ctx.db.primary.update(c).set({ status: 'not_upheld', resolvedAt: ctx.clock.now() }).where(and(eq(c.dealId, dealId), inArray(c.status, ['pending', 'case_opened']))); };
  return { request, agree, decline, escalateOverdue, notUpheld };
};
export type Cancellations = ReturnType<typeof createCancellations>;

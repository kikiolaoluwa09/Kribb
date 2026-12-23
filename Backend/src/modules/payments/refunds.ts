import { and, asc, eq, inArray, ne } from 'drizzle-orm';
import type { PartnerRefund } from '../../contracts/adapters.js';
import type { Actor, DealView, SettlementPort, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { decisionStands } from '../../domain/deal/can-release.js';
import { HOLDING_MONEY } from '../../domain/deal/states.js';
import { q, schema } from '../../platform/db/index.js';
import { fail, invalidField } from '../../platform/errors/index.js';
import { newId } from '../../platform/ids.js';
import { ZERO, subtract, sum } from '../../platform/money/index.js';
import { ACCOUNTS, type Ledger } from './ledger.js';
import type { Receipts } from './receipts.js';
import type { Recoveries } from './recoveries.js';
import { system, wasRejected, type Partner, type Payment, type Refund, type Store } from './store.js';

const { refunds: r, payments: p } = schema;
type Reason = 'case_decision' | 'cancellation' | 'duplicate' | 'late' | 'wrong_amount' | 'name_mismatch' | 'unknown_payment';
type RefundRequest = Parameters<SettlementPort['requestRefund']>[0];

/** Money going back to whoever paid it. Asked for by a person, or automatic for money that fits no payment. */
export const createRefunds = (ctx: AppContext, s: { store: Store; ledger: Ledger; receipts: Receipts; recoveries: Recoveries }) => {
  const { store, ledger, receipts, recoveries } = s;
  const { payment: partner } = ctx.adapters;
  const count = (event: string) => ctx.telemetry.settlements.inc({ event });
  const audit = (tx: Tx, actor: Actor, action: string, row: Refund, after: object, reason?: string) =>
    ctx.audit(tx, { actor, action: `refund.${action}`, entity: { type: 'refund', id: row.id }, before: { status: row.status }, after, evidence: { deal_id: row.dealId, payment_id: row.paymentId, case_id: row.caseId, cancellation_id: row.cancellationId }, ...(reason ? { reason } : {}) });

  const insert = async (tx: Tx, i: Pick<Refund, 'paymentId' | 'dealId' | 'caseId' | 'cancellationId' | 'amount' | 'idempotencyKey' | 'attempt'> & { reason: Reason; status: 'pending' | 'awaiting_recovery' }): Promise<Refund | null> =>
    (await q(tx).insert(r).values({ id: newId(), ...i, createdAt: ctx.clock.now() }).onConflictDoNothing().returning())[0] ?? null;

  /** J9's other half: money that fitted nothing goes back whole, without anyone asking. */
  const sendBack = async (tx: Tx, row: Payment, reason: Exclude<Reason, 'case_decision' | 'cancellation'>, by: Actor): Promise<void> => {
    const made = await insert(tx, { paymentId: row.id, dealId: row.dealId, caseId: null, cancellationId: null, amount: row.amount, idempotencyKey: `refund:${row.id}`, attempt: 1, reason, status: 'pending' });
    if (!made) return;
    await audit(tx, by, 'requested', made, { amount: made.amount }, reason);
    await store.next(tx, 'refund', made.id, row.dealId);
  };

  const confirmedPayment = async (tx: Tx, dealId: Uuid): Promise<Payment> => {
    const [row] = await q(tx).select().from(p).where(and(eq(p.dealId, dealId), eq(p.purpose, 'deal'), eq(p.status, 'confirmed')));
    if (!row) throw fail('STATE_CHANGED', { payment: 'not_confirmed' });
    return row;
  };
  /** E12: the case team decided on a refund after everyone was paid. The same rule as before release: a big one needs two people. */
  const assertDecidedAfterPayout = async (tx: Tx, i: RefundRequest): Promise<void> => {
    if (i.actor.type !== 'staff' || !i.actor.roles.some((x) => x === 'case_reviewer' || x === 'case_lead')) throw fail('ROLE_NOT_ALLOWED');
    const decision = i.source.kind === 'case' ? await ctx.ports.cases.getDecision(i.source.decisionId, tx) : null;
    if (!decision || decision.dealId !== i.dealId || decision.outcome !== 'refund') throw fail('CASE_OPEN', { decision: 'not_a_refund' });
    if (decision.refundAmount !== null && decision.refundAmount !== i.amount) throw invalidField('amount', 'must_equal_decision');
    if (!decisionStands(decision, i.amount > (await ctx.config.getConfig('money.maker_checker_threshold_kobo', ctx.clock.now())))) throw fail('CASE_OPEN', { decision: 'needs_second_approval' });
  };

  /**
   * SettlementPort.requestRefund. T20, T22 or T33 decide whether this person may ask. Asking again for the same case or
   * cancellation returns the first refund.
   */
  const requestRefund: SettlementPort['requestRefund'] = async (i, tx) => {
    const deal = await store.lockDeal(tx, i.dealId);
    const sourceId = i.source.kind === 'case' ? i.source.caseId : i.source.cancellationId;
    const [before] = await q(tx).select({ id: r.id }).from(r).where(eq(r.idempotencyKey, sourceId));
    if (before) return before.id;
    if (i.amount <= ZERO) throw invalidField('amount', 'must_be_positive');
    const payment = await confirmedPayment(tx, deal.id);
    const base = {
      paymentId: payment.id, dealId: deal.id, amount: i.amount, idempotencyKey: sourceId, attempt: 1,
      caseId: i.source.kind === 'case' ? i.source.caseId : null, cancellationId: i.source.kind === 'cancellation' ? i.source.cancellationId : null,
      reason: i.source.kind === 'case' ? 'case_decision' as const : 'cancellation' as const,
    };
    const row = deal.status === 'SETTLED' ? await afterPayout(tx, i, deal, payment, base) : await fromHeld(tx, i, deal, base);
    await audit(tx, i.actor, 'requested', row, { status: row.status, amount: row.amount }, i.reason);
    await ctx.emit(tx, { type: 'refund.requested', aggregate: 'refund', aggregateId: row.id, dealId: deal.id, audience: [deal.renterId], payload: { deal_id: deal.id, refund_id: row.id, payment_id: payment.id, amount: row.amount, reason: base.reason } });
    count('refund_requested');
    if (row.status === 'pending') await store.next(tx, 'refund', row.id, deal.id);
    return row.id;
  };
  type Base = Omit<Parameters<typeof insert>[1], 'status'>;
  const fromHeld = async (tx: Tx, i: RefundRequest, deal: DealView, base: Base): Promise<Refund> => {
    const held = await ledger.balance(ACCOUNTS.held(deal.id), tx);
    if (HOLDING_MONEY.includes(deal.status) && held > ZERO) {
      if (i.amount > held) throw invalidField('amount', 'more_than_held');
      if (i.amount < held) throw invalidField('amount', 'must_be_full'); // G-108: nothing says who would get the rest
    }
    await ctx.transitionDeal(tx, { dealId: deal.id, actor: i.actor, ...(i.source.kind === 'case' ? { event: 'case_decided_refund', context: { decisionId: i.source.decisionId, reason: i.reason } } : { event: 'cancellation_agreed', context: { reason: i.reason } }) });
    const row = (await insert(tx, { ...base, status: 'pending' }))!;
    await ledger.post(tx, { key: `refund:${row.idempotencyKey}`, kind: 'refund', entries: [{ account: ACCOUNTS.held(deal.id), debit: i.amount, dealId: deal.id }, { account: ACCOUNTS.refundPayable(deal.id), credit: i.amount, dealId: deal.id }] });
    await store.say(tx, deal.id, 'refund_started');
    return row;
  };
  /** The deal stays SETTLED (G-07). The Q14 policy alone says who repays, how, and whether the renter waits for it. */
  const afterPayout = async (tx: Tx, i: RefundRequest, deal: DealView, payment: Payment, base: Base): Promise<Refund> => {
    await assertDecidedAfterPayout(tx, i);
    const earlier = await q(tx).select({ amount: r.amount }).from(r).where(and(eq(r.paymentId, payment.id), ne(r.status, 'failed')));
    if (i.amount > subtract(payment.amount, sum(earlier.map((x) => x.amount)))) throw invalidField('amount', 'more_than_paid');
    const plan = await recoveries.planFor(tx, deal.id, i.amount);
    const row = (await insert(tx, { ...base, status: plan.refundRenterNow ? 'pending' : 'awaiting_recovery' }))!;
    await recoveries.record(tx, row, plan, i.actor);
    if (plan.refundRenterNow) await recoveries.fund(tx, row);
    return row;
  };

  // ── Sending ─────────────────────────────────────────────────
  const claim = (id: Uuid) => ctx.db.tx(async (tx) => {
    const [row] = await q(tx).select().from(r).where(eq(r.id, id)).for('update');
    if (!row || !['pending', 'instructed'].includes(row.status)) return null;
    const deal = row.dealId ? await store.deal(row.dealId, tx) : null;
    if (deal && store.frozen(deal)) return null;
    // Money to refund a settled deal has already gone out, so make sure this wouldn't be somebody else's.
    if (deal?.status === 'SETTLED' && ['case_decision', 'cancellation'].includes(row.reason) && row.status === 'pending' && !(await ledger.ifSolvent(tx, ZERO, () => Promise.resolve()))) {
      store.alert('refund_waits_for_float', { dealId: row.dealId, paymentId: row.paymentId });
      return null;
    }
    await q(tx).update(r).set({ status: 'instructed' }).where(eq(r.id, id));
    const payment = (await store.payment(row.paymentId, tx))!;
    return { row, again: row.status === 'instructed', paymentRef: await store.partnerRefOf(payment, tx) };
  });
  /** The money queue's `refund` step. Safe to run at any point, any number of times. */
  const send = async (id: Uuid): Promise<void> => {
    const c = await claim(id);
    if (!c) return;
    let sent: PartnerRefund;
    try {
      // R18: after a crash or a timeout, look before asking again.
      sent = (c.again ? await partner.findRefund(c.row.idempotencyKey) : null) ?? await partner.refund({ paymentRef: c.paymentRef, amount: c.row.amount, idempotencyKey: c.row.idempotencyKey });
    } catch (e) {
      if (!wasRejected(e)) throw e;
      store.alert('refund_rejected', { dealId: c.row.dealId, paymentId: c.row.paymentId }); // settlement.resume tries again
      return;
    }
    await ctx.db.tx(async (tx) => {
      const [saved] = await q(tx).update(r).set({ status: 'processing', partnerRef: sent.ref }).where(and(eq(r.id, id), eq(r.status, 'instructed'))).returning();
      if (saved) await audit(tx, system('settlement'), 'sent', { ...saved, status: 'instructed' }, { status: 'processing' });
    });
    if (sent.status !== 'pending') await settle(sent.ref, { type: 'partner', eventId: id });
  };

  // ── The partner's answer ────────────────────────────────────
  const succeeded = async (tx: Tx, row: Refund, payment: Payment, by: Partner): Promise<void> => {
    const { id: refundId, dealId, amount } = row;
    const owedOn = payment.purpose === 'unmatched' ? ACCOUNTS.suspense(payment.id) : ACCOUNTS.refundPayable(dealId!);
    await ledger.post(tx, { key: `refund_paid:${refundId}`, kind: payment.purpose === 'unmatched' ? 'unmatched_refund' : 'refund_paid', entries: [{ account: owedOn, debit: amount, dealId, paymentId: payment.id }, { account: ACCOUNTS.partner, credit: amount, dealId, paymentId: payment.id }] });
    await q(tx).update(r).set({ status: 'succeeded' }).where(eq(r.id, refundId));
    await audit(tx, by, 'succeeded', row, { status: 'succeeded' });
    if (payment.payerId) await receipts.issue(tx, { kind: 'refund', sourceId: refundId, ownerId: payment.payerId, lines: [{ code: 'refund', label: 'Refund', amount }], total: amount });
    await ctx.emit(tx, { type: 'refund.succeeded', aggregate: 'refund', aggregateId: refundId, ...(dealId ? { dealId } : {}), audience: payment.payerId ? [payment.payerId] : [], payload: { deal_id: dealId, refund_id: refundId, payment_id: payment.id, amount } });
    count('refund_succeeded');
    if (dealId && payment.purpose === 'deal') await completeDeal(tx, dealId, by);
  };
  /** T27. Also run by settlement.resume, for a refund that arrived while the deal was frozen. */
  const completeDeal = async (tx: Tx, dealId: Uuid, by: Actor): Promise<void> => {
    if (!(await store.tryTransition(tx, { dealId, event: 'refund_completed', actor: by }))) return;
    await ctx.ports.listings.releaseHold((await store.deal(dealId, tx)).listingId, dealId, tx);
    await store.say(tx, dealId, 'refund_paid');
  };
  /** A failed refund is never edited into a new one. The next try is its own row with its own key (G-49). */
  const failed = async (tx: Tx, row: Refund, by: Partner): Promise<void> => {
    await q(tx).update(r).set({ status: 'failed' }).where(eq(r.id, row.id));
    await audit(tx, by, 'failed', row, { status: 'failed' });
    count('refund_failed');
    if (row.attempt >= (await ctx.config.getConfig('refund.max_attempts', ctx.clock.now()))) { store.alert('refund_failed', { dealId: row.dealId, paymentId: row.paymentId }); return; }
    const attempt = row.attempt + 1;
    const next = await insert(tx, {
      paymentId: row.paymentId, dealId: row.dealId, caseId: row.caseId, cancellationId: row.cancellationId, amount: row.amount, reason: row.reason as Reason, attempt, idempotencyKey: `${row.idempotencyKey.replace(/#\d+$/, '')}#${attempt}`, status: 'pending',
    });
    if (next) await store.next(tx, 'refund', next.id, row.dealId);
  };
  const settle = async (ref: string, by: Partner): Promise<string> => {
    const now = await partner.getRefund(ref);
    if (now.status === 'pending') return 'waiting';
    return ctx.db.tx(async (tx) => {
      const [found] = await q(tx).select({ id: r.id, dealId: r.dealId }).from(r).where(eq(r.partnerRef, ref));
      if (!found) throw new Error('no refund has this reference yet'); // our own answer may still be on its way
      if (found.dealId) await store.lockDeal(tx, found.dealId);
      const [row] = await q(tx).select().from(r).where(eq(r.id, found.id)).for('update');
      if (row!.status === 'succeeded' || row!.status === 'failed') return 'repeat';
      if (now.status === 'failed') await failed(tx, row!, by);
      else await succeeded(tx, row!, (await store.payment(row!.paymentId, tx))!, by);
      return now.status;
    });
  };
  /** For settlement.resume. */
  const unfinished = () => ctx.db.primary.select().from(r).where(inArray(r.status, ['pending', 'instructed', 'processing'])).orderBy(asc(r.id)).limit(500);
  return { sendBack, requestRefund, send, settle, unfinished, completeDeal };
};
export type Refunds = ReturnType<typeof createRefunds>;

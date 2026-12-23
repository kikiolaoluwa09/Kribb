import { and, asc, eq, inArray, ne, notExists, sql } from 'drizzle-orm';
import type { Actor, Kobo, PostPayoutRecoveryPolicy, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { q, schema } from '../../platform/db/index.js';
import { newId } from '../../platform/ids.js';
import { addDays, lagosDate } from '../../platform/time/index.js';
import { ACCOUNTS, type Ledger } from './ledger.js';
import { system, wasRejected, type Refund, type Store } from './store.js';

const { commissionRecoveries: c, payouts: po, transfers: t, payoutAccounts, refunds: r } = schema;
type Plan = Awaited<ReturnType<PostPayoutRecoveryPolicy['plan']>>;

/** One lock per person, so money is never taken back from an account that a new transfer is on its way into. */
export const lockRecipient = async (tx: Tx, recipientId: Uuid): Promise<void> => { await q(tx).execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`recipient:${recipientId}`}, 0))`); };

/** E12: what recipients owe back. Every choice is the Q14 policy's. Nobody's bank is ever debited: only money already at the partner can be moved. */
export const createRecoveries = (ctx: AppContext, s: { store: Store; ledger: Ledger; kribbAccount: string }) => {
  const { store, ledger } = s;
  const { payment: partner } = ctx.adapters;

  const planFor = async (tx: Tx, dealId: Uuid, refund: Kobo): Promise<Plan> => {
    const paid = await q(tx).select().from(po).where(and(eq(po.dealId, dealId), eq(po.status, 'paid')));
    return ctx.openPolicies.postPayoutRecovery.plan({ dealId, refund, paidOut: paid.map((x) => ({ payoutId: x.id, party: x.recipientRole as 'landlord' | 'agent' | 'kribb', recipientId: x.recipientId, amount: x.amount })) });
  };
  const record = async (tx: Tx, refund: Refund, plan: Plan, by: Actor): Promise<void> => {
    if (plan.recoveries.length === 0) { store.alert('recovery_plan_empty', { dealId: refund.dealId }); return; }
    const roles = new Map((await q(tx).select({ id: po.id, role: po.recipientRole }).from(po).where(eq(po.dealId, refund.dealId!))).map((x) => [x.id, x.role!]));
    for (const x of plan.recoveries) {
      const [row] = await q(tx).insert(c).values({
        id: newId(), payoutId: x.payoutId, caseId: refund.caseId, refundId: refund.id, dealId: refund.dealId!, party: roles.get(x.payoutId)!, amount: x.amount, method: x.method, status: 'owed',
        reviewUntil: plan.sanctionsAfterDays === null ? null : lagosDate(addDays(ctx.clock.now(), plan.sanctionsAfterDays)), createdAt: ctx.clock.now(),
      }).returning();
      await ctx.audit(tx, { actor: by, action: 'recovery.recorded', entity: { type: 'recovery', id: row!.id }, after: { party: row!.party, amount: row!.amount, method: row!.method }, evidence: { deal_id: refund.dealId, refund_id: refund.id } });
      if (row!.method === 'partner_request') await store.next(tx, 'recovery', row!.id, refund.dealId);
    }
    store.alert('refund_after_payout', { dealId: refund.dealId }); // 12 shows finance the rows and the sanctions date
  };
  /** The renter's refund is owed now, against what the recipients owe Kribb. */
  const fund = async (tx: Tx, refund: Refund): Promise<void> => {
    const dealId = refund.dealId!;
    await ledger.post(tx, { key: `refund:${refund.idempotencyKey}`, kind: 'recovery', entries: [{ account: ACCOUNTS.recoverable(dealId), debit: refund.amount, dealId }, { account: ACCOUNTS.refundPayable(dealId), credit: refund.amount, dealId }] });
  };

  /** Money sitting in, or on its way into, this person's account at the partner is for a payout that hasn't been paid. */
  const hasPayoutInFlight = async (tx: Tx, recipientId: Uuid): Promise<boolean> => (await q(tx).select({ id: t.id }).from(t).where(and(
    eq(t.recipientId, recipientId), inArray(t.status, ['instructed', 'created']),
    notExists(q(tx).select({ one: sql`1` }).from(po).where(and(eq(po.transferId, t.id), eq(po.status, 'paid')))),
  )).limit(1)).length > 0;
  const accountOf = async (tx: Tx, payoutId: Uuid): Promise<{ recipientId: Uuid | null; accountId: string } | null> => {
    const [row] = await q(tx).select({ recipientId: po.recipientId, role: po.recipientRole, token: payoutAccounts.accountToken }).from(po).leftJoin(payoutAccounts, eq(payoutAccounts.id, po.payoutAccountId)).where(eq(po.id, payoutId));
    if (row?.role === 'kribb') return { recipientId: null, accountId: s.kribbAccount };
    return row?.token ? { recipientId: row.recipientId, accountId: row.token } : null;
  };
  /** The money queue's `recovery` step. Takes the whole amount, or nothing yet. */
  const collect = async (id: Uuid): Promise<void> => {
    await ctx.db.tx(async (tx) => {
      const [row] = await q(tx).select().from(c).where(eq(c.id, id)).for('update');
      if (row?.status !== 'owed' || row.method !== 'partner_request') return;
      const from = await accountOf(tx, row.payoutId!);
      if (!from) return;
      const key = `recovery:${row.id}`;
      if (from.recipientId) await lockRecipient(tx, from.recipientId);
      let taken = await partner.findTransfer(key);
      if (!taken) {
        if (from.recipientId && (await hasPayoutInFlight(tx, from.recipientId))) return;
        try { taken = await partner.takeBack({ recipientAccountId: from.accountId, amount: row.amount!, idempotencyKey: key }); } catch (e) { if (wasRejected(e)) return; throw e; } // nothing there yet
      }
      await q(tx).update(c).set({ status: 'recovered', partnerRef: taken.ref, recoveredAt: ctx.clock.now() }).where(eq(c.id, row.id));
      await ledger.post(tx, { key, kind: 'recovery', entries: [{ account: ACCOUNTS.partner, debit: row.amount!, dealId: row.dealId }, { account: ACCOUNTS.recoverable(row.dealId), credit: row.amount!, dealId: row.dealId }] });
      await ctx.audit(tx, { actor: system('settlement'), action: 'recovery.collected', entity: { type: 'recovery', id: row.id }, before: { status: 'owed' }, after: { status: 'recovered' }, evidence: { deal_id: row.dealId } });
      await refundOnceRecovered(tx, row.refundId);
    });
  };
  const refundOnceRecovered = async (tx: Tx, refundId: Uuid): Promise<void> => {
    const [refund] = await q(tx).select().from(r).where(eq(r.id, refundId)).for('update');
    if (refund?.status !== 'awaiting_recovery') return;
    const [open] = await q(tx).select({ id: c.id }).from(c).where(and(eq(c.refundId, refundId), ne(c.status, 'recovered'))).limit(1);
    if (open) return;
    await q(tx).update(r).set({ status: 'pending' }).where(eq(r.id, refundId));
    await fund(tx, refund);
    await store.next(tx, 'refund', refundId, refund.dealId);
  };
  /** For settlement.resume: the ones the partner can be asked about. */
  const waiting = () => ctx.db.primary.select({ id: c.id, dealId: c.dealId }).from(c).where(and(eq(c.status, 'owed'), eq(c.method, 'partner_request'))).orderBy(asc(c.id)).limit(500);
  return { planFor, record, fund, collect, waiting };
};
export type Recoveries = ReturnType<typeof createRecoveries>;

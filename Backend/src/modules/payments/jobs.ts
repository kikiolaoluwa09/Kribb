import type { Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { schema } from '../../platform/db/index.js';
import { and, eq, inArray } from 'drizzle-orm';
import type { Cancellations } from './cancellations.js';
import type { Collections } from './collections.js';
import type { MoveInDue } from './move-in-due.js';
import type { PayoutAccounts } from './payout-accounts.js';
import type { Payouts } from './payouts.js';
import type { Reconciliation } from './reconciliation.js';
import type { Recoveries } from './recoveries.js';
import type { Refunds } from './refunds.js';
import type { Step, Store } from './store.js';
import type { Transfers } from './transfers.js';

export interface JobServices {
  store: Store; collections: Collections; due: MoveInDue; accounts: PayoutAccounts; reconciliation: Reconciliation; cancellations: Cancellations;
  transfers: Transfers; payouts: Payouts; refunds: Refunds; recoveries: Recoveries;
}

/** Scheduled work and the money queue. No job can release or refund: nothing here may import release.ts (R3, R4). */
export const createJobs = (ctx: AppContext, s: JobServices) => {
  /** Puts work back on the money queue, which runs one step at a time per deal and stops while payments are paused. */
  const again = async (step: Step, rows: { id: Uuid; dealId: Uuid | null }[]): Promise<void> => {
    if (rows.length > 0) await ctx.db.tx(async (tx) => { for (const x of rows) await s.store.next(tx, step, x.id, x.dealId); });
  };
  const paused = async (): Promise<boolean> => ['payments_paused', 'maintenance'].includes((await ctx.windows.current()).status);

  const resumeDeal = async (dealId: Uuid): Promise<void> => {
    const db = ctx.db.primary;
    await s.transfers.run(dealId);
    const { payouts: po, refunds: r } = schema;
    for (const x of await db.select().from(po).where(and(eq(po.dealId, dealId), inArray(po.status, ['queued', 'moving', 'instructed'])))) await s.payouts.send(x.id);
    for (const x of await db.select().from(r).where(and(eq(r.dealId, dealId), inArray(r.status, ['pending', 'instructed'])))) await s.refunds.send(x.id);
    // The partner's answer may have come while the deal was stopped.
    const [paid] = await db.select({ id: po.id }).from(po).where(and(eq(po.dealId, dealId), eq(po.status, 'paid'))).limit(1);
    const [refunded] = await db.select({ id: r.id }).from(r).innerJoin(schema.payments, eq(schema.payments.id, r.paymentId)).where(and(eq(r.dealId, dealId), eq(r.status, 'succeeded'), eq(schema.payments.purpose, 'deal'))).limit(1);
    await ctx.db.tx(async (tx) => {
      await s.store.lockDeal(tx, dealId);
      if (paid) await s.payouts.completeDeal(tx, dealId, { type: 'partner', eventId: paid.id });
      if (refunded) await s.refunds.completeDeal(tx, dealId, { type: 'partner', eventId: refunded.id });
    });
  };
  const STEPS: Record<Step, (id: Uuid) => Promise<void>> = {
    transfers: (id) => s.transfers.run(id), payout: (id) => s.payouts.send(id), refund: (id) => s.refunds.send(id), recovery: (id) => s.recoveries.collect(id), resume: resumeDeal,
  };
  /** settlement.resume: whatever a crash, an outage or a lost webhook left halfway. Every step looks before it acts, so asking twice is safe. */
  const resume = async (): Promise<void> => {
    if (await paused()) return;
    await again('transfers', [...new Set([...await s.transfers.unfinished(), ...await s.payouts.needingAccount()])].map((id) => ({ id, dealId: id })));
    const [payouts, refunds] = [await s.payouts.unfinished(), await s.refunds.unfinished()];
    await again('payout', payouts.filter((x) => x.status !== 'processing'));
    await again('refund', refunds.filter((x) => x.status !== 'processing'));
    await again('recovery', await s.recoveries.waiting());
    // Sent, and no answer yet: ask, in case the webhook was lost.
    const ask = async (x: { id: Uuid; dealId: Uuid | null; partnerRef: string | null }, settle: Payouts['settle']) => {
      await settle(x.partnerRef!, { type: 'partner', eventId: x.id }).catch((e: unknown) => ctx.logger.warn('the partner could not be asked', { deal_id: x.dealId, error_name: e instanceof Error ? e.name : typeof e }));
    };
    for (const x of payouts.filter((y) => y.status === 'processing')) await ask(x, s.payouts.settle);
    for (const x of refunds.filter((y) => y.status === 'processing')) await ask(x, s.refunds.settle);
  };
  const accountActivated = async (userId: Uuid): Promise<void> => { await again('transfers', (await s.payouts.needingAccount(userId)).map((id) => ({ id, dealId: id }))); };

  const register = (): void => {
    const { queues, events } = ctx;
    queues.schedule('payments.expire', '* * * * *', () => s.collections.expireDue());
    queues.schedule('payments.poll_stuck', '*/10 * * * *', () => s.collections.pollStuck());
    queues.schedule('deals.move_in_start', '5 0 * * *', () => s.due.startDue());
    queues.schedule('deals.move_in_reminders', '0 9 * * *', () => s.due.remind());
    queues.schedule('payout_accounts.activate', '*/5 * * * *', () => s.accounts.activateAll());
    queues.schedule('reconcile.partner', '0 2 * * *', () => s.reconciliation.run());
    queues.schedule('cancellations.escalate', '*/15 * * * *', () => s.cancellations.escalateOverdue());
    queues.schedule('settlement.resume', '*/10 * * * *', resume);
    events.on('money.step_due', { consumer: 'payments.step', queue: 'money' }, (e) => STEPS[e.payload.step](e.payload.id));
    events.on('payout_account.activated', { consumer: 'payments.account_activated', queue: 'scheduled' }, (e) => accountActivated(e.payload.user_id));
    events.on('payout_account.added', { consumer: 'payments.warn_owner', queue: 'notifications' }, (e) => s.accounts.warnOwner(e.payload.payout_destination_id));
    events.on('deal.state_changed', { consumer: 'payments.cancellation_not_upheld', queue: 'scheduled' }, async (e) => { if (e.payload.event === 'cancellation_not_upheld') await s.cancellations.notUpheld(e.payload.deal_id); });
  };
  return { register, resume, resumeDeal, STEPS };
};

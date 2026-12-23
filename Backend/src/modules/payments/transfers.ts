import { and, eq, inArray } from 'drizzle-orm';
import type { Transfer as Sent } from '../../contracts/adapters.js';
import type { Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { q, schema } from '../../platform/db/index.js';
import { newId, references } from '../../platform/ids.js';
import { ACCOUNTS, type Ledger } from './ledger.js';
import type { PayoutAccounts } from './payout-accounts.js';
import type { Payouts } from './payouts.js';
import { lockRecipient } from './recoveries.js';
import { system, wasRejected, type PayoutAccount, type Store, type Transfer } from './store.js';

const { transfers: t, payouts: po, releases, payoutAccounts } = schema;
const ORDER = ['landlord', 'agent', 'kribb'];
const ACTOR = system('settlement');

/** Moves each released share from the pooled balance to its owner's account at the partner. Landlord, then agent, then Kribb. */
export const createTransfers = (ctx: AppContext, s: { store: Store; ledger: Ledger; accounts: PayoutAccounts; payouts: Payouts; kribbAccount: string }) => {
  const { store, ledger, accounts, payouts } = s;
  const { payment: partner } = ctx.adapters;

  const forDeal = async (dealId: Uuid): Promise<Transfer[]> => (await ctx.db.primary.select({ t }).from(t).innerJoin(releases, eq(releases.id, t.releaseId)).where(eq(releases.dealId, dealId)))
    .map((x) => x.t).sort((a, b) => ORDER.indexOf(a.recipientRole) - ORDER.indexOf(b.recipientRole));
  const lock = async (tx: Tx, id: Uuid): Promise<Transfer> => (await q(tx).select().from(t).where(eq(t.id, id)).for('update'))[0]!;

  /** R18: one key per share. If it may have been sent before, look first. Null when the partner refused it. */
  const send = async (row: Transfer, dealRef: string, to: string): Promise<Sent | null> => {
    try {
      const sent = await partner.findTransfer(row.idempotencyKey) ?? (await partner.release({ dealRef, transfers: [{ recipientAccountId: to, amount: row.amount }], idempotencyKey: row.idempotencyKey }))[0];
      return sent && sent.status !== 'failed' ? sent : null;
    } catch (e) { if (wasRejected(e)) return null; throw e; }
  };
  const refused = (dealId: Uuid): void => { store.alert('transfer_rejected', { dealId }); }; // settlement.resume tries again with the same key

  /** Fixes where it goes, before the first send. Null when it can't be sent yet. */
  const claim = (dealId: Uuid, row: Transfer): Promise<{ row: Transfer; account: PayoutAccount } | null> => ctx.db.tx(async (tx) => {
    await store.lockDeal(tx, dealId);
    const now = await lock(tx, row.id);
    if (now.status === 'created') return null;
    await lockRecipient(tx, now.recipientId!);
    if (now.payoutAccountId) return { row: now, account: (await q(tx).select().from(payoutAccounts).where(eq(payoutAccounts.id, now.payoutAccountId)))[0]! };
    const account = await accounts.active(now.recipientId!, tx);
    if (!account) { // G-27: it waits for one
      await payouts.wait(tx, dealId, now);
      return null;
    }
    const [claimed] = await q(tx).update(t).set({ status: 'instructed', payoutAccountId: account.id }).where(eq(t.id, now.id)).returning();
    return { row: claimed!, account };
  });
  const created = async (tx: Tx, row: Transfer, sent: Sent, dealId: Uuid, audience: Uuid[]): Promise<void> => {
    await q(tx).update(t).set({ status: 'created', partnerRef: sent.ref }).where(eq(t.id, row.id));
    await ctx.audit(tx, { actor: ACTOR, action: 'transfer.created', entity: { type: 'transfer', id: row.id }, before: { status: row.status }, after: { status: 'created', amount: row.amount, role: row.recipientRole }, evidence: { deal_id: dealId } });
    await store.tryTransition(tx, { dealId, event: 'transfers_instructed', actor: ACTOR }); // T23, on the first
    await ctx.emit(tx, { type: 'transfer.instructed', aggregate: 'transfer', aggregateId: row.id, dealId, audience, payload: { deal_id: dealId, transfer_id: row.id, recipient_role: row.recipientRole as 'landlord', amount: row.amount } });
    ctx.telemetry.settlements.inc({ event: 'transferred' });
  };
  const toPerson = async (dealId: Uuid, dealRef: string, row: Transfer): Promise<void> => {
    const c = await claim(dealId, row);
    if (!c) return;
    const sent = await send(c.row, dealRef, c.account.accountToken);
    if (!sent) { refused(dealId); return; }
    await ctx.db.tx(async (tx) => {
      await store.lockDeal(tx, dealId);
      const now = await lock(tx, row.id);
      if (now.status === 'created') return;
      await created(tx, now, sent, dealId, [now.recipientId!]);
      await payouts.queue(tx, dealId, now, c.account.id);
    });
  };

  /** J5. Kribb's share goes last, and only if everyone else could still be paid in full afterwards (G-15). */
  const toKribb = async (dealId: Uuid, dealRef: string, row: Transfer): Promise<void> => {
    if (row.status === 'pending') {
      const ok = await ctx.db.tx((tx) => ledger.ifSolvent(tx, row.amount, async () => { await q(tx).update(t).set({ status: 'instructed' }).where(and(eq(t.id, row.id), eq(t.status, 'pending'))); }));
      if (!ok) { store.alert('kribb_transfer_waits_for_float', { dealId }); return; }
    }
    const sent = await send(row, dealRef, s.kribbAccount);
    if (!sent) { refused(dealId); return; }
    await ctx.db.tx(async (tx) => {
      await store.lockDeal(tx, dealId);
      const now = await lock(tx, row.id);
      if (now.status === 'created') return;
      await created(tx, now, sent, dealId, []);
      await ledger.post(tx, { key: `kribb_transfer:${row.id}`, kind: 'kribb_transfer', entries: [{ account: ACCOUNTS.own, debit: row.amount, dealId }, { account: ACCOUNTS.partner, credit: row.amount, dealId }] });
      // Kribb has its share once it reaches its own account. The row is what a later refund is shared out over (E12).
      await q(tx).insert(po).values({ id: newId(), reference: await references.payout(tx), releaseId: row.releaseId, dealId, transferId: row.id, recipientRole: 'kribb', amount: row.amount, status: 'paid', idempotencyKey: row.id, paidAt: ctx.clock.now(), createdAt: ctx.clock.now() });
    });
  };

  /** The money queue's `transfers` step. Does whatever is still to do for this deal, and nothing twice. */
  const run = async (dealId: Uuid): Promise<void> => {
    const deal = await store.deal(dealId);
    if (store.frozen(deal)) return;
    for (const row of await forDeal(dealId)) {
      if (row.status === 'created') continue;
      if (row.recipientRole === 'kribb') await toKribb(dealId, deal.reference, row);
      else await toPerson(dealId, deal.reference, row);
    }
    await payouts.retryFailed(dealId);
  };
  /** Deals with a share not yet sent. */
  const unfinished = async (): Promise<Uuid[]> => (await ctx.db.primary.selectDistinct({ id: releases.dealId }).from(t).innerJoin(releases, eq(releases.id, t.releaseId)).where(inArray(t.status, ['pending', 'instructed'])).limit(500)).map((x) => x.id!);
  return { run, unfinished };
};
export type Transfers = ReturnType<typeof createTransfers>;

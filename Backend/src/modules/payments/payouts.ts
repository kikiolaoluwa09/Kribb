import { and, asc, desc, eq, inArray, notExists, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { PartnerPayout } from '../../contracts/adapters.js';
import type { Actor, DealView, Role, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { q, schema } from '../../platform/db/index.js';
import { newId, references } from '../../platform/ids.js';
import { ACCOUNTS, type Ledger, type Line } from './ledger.js';
import type { PayoutAccounts } from './payout-accounts.js';
import type { Receipts } from './receipts.js';
import { system, wasRejected, type Partner, type Payout, type PayoutAccount, type Store, type Transfer } from './store.js';

const { payouts: po, transfers: t, payoutAccounts, releases } = schema;
const ACTOR = system('settlement');
const OVER = ['failed', 'returned'];
/** The bank's trouble, not the account's, so the same account may be tried again. */
const TRY_SAME_ACCOUNT = 'bank_unavailable';
const MAX_SAME_ACCOUNT = 3;

/** From the recipient's account at the partner to their bank. Each try is its own row; a transfer never has two live ones. */
export const createPayouts = (ctx: AppContext, s: { store: Store; ledger: Ledger; receipts: Receipts; accounts: PayoutAccounts }) => {
  const { store, ledger, receipts, accounts } = s;
  const { payment: partner } = ctx.adapters;
  const count = (event: string) => ctx.telemetry.settlements.inc({ event });
  const audit = (tx: Tx, actor: Actor, action: string, row: Payout, after: object, reason?: string) =>
    ctx.audit(tx, { actor, action: `payout.${action}`, entity: { type: 'payout', id: row.id }, before: { status: row.status }, after, evidence: { deal_id: row.dealId, transfer_id: row.transferId, attempt: row.attempt }, ...(reason ? { reason } : {}) });

  // ── Making attempts ─────────────────────────────────────────
  const insert = async (tx: Tx, dealId: Uuid, tr: Transfer, i: { attempt: number; status: 'pending_release' | 'queued' | 'moving'; payoutAccountId: Uuid | null }): Promise<Payout> => {
    const [row] = await q(tx).insert(po).values({
      id: newId(), reference: await references.payout(tx), releaseId: tr.releaseId, dealId, transferId: tr.id, recipientId: tr.recipientId, recipientRole: tr.recipientRole, amount: tr.amount, ...i,
      idempotencyKey: i.attempt === 1 ? tr.id : `${tr.id}:${i.attempt}`, createdAt: ctx.clock.now(),
    }).returning();
    return row!;
  };
  const latest = async (tx: Tx, transferId: Uuid): Promise<Payout | null> => (await q(tx).select().from(po).where(eq(po.transferId, transferId)).orderBy(desc(po.attempt)).limit(1).for('update'))[0] ?? null;
  /** No account to pay yet. The person sees it waiting and why. */
  const wait = async (tx: Tx, dealId: Uuid, tr: Transfer): Promise<void> => {
    if (await latest(tx, tr.id)) return;
    await audit(tx, ACTOR, 'waiting', await insert(tx, dealId, tr, { attempt: 1, status: 'pending_release', payoutAccountId: null }), { reason: 'no_active_account' });
    count('payout_waiting');
  };
  /** The money has reached their account at the partner. */
  const queue = async (tx: Tx, dealId: Uuid, tr: Transfer, payoutAccountId: Uuid): Promise<void> => {
    const waiting = await latest(tx, tr.id);
    const row = waiting ? (await q(tx).update(po).set({ status: 'queued', payoutAccountId }).where(eq(po.id, waiting.id)).returning())[0]! : await insert(tx, dealId, tr, { attempt: 1, status: 'queued', payoutAccountId });
    await store.next(tx, 'payout', row.id, dealId);
  };
  /**
   * E11. A failed payout is tried again once the person has another active account, or the same one if only the bank was down.
   * The money still sits in the old account at the partner, so it is moved first.
   */
  const retryFailed = async (dealId: Uuid): Promise<void> => {
    const rows = await ctx.db.primary.select({ t }).from(t).innerJoin(releases, eq(releases.id, t.releaseId)).where(and(eq(releases.dealId, dealId), eq(t.status, 'created'), inArray(t.recipientRole, ['landlord', 'agent'])));
    for (const { t: { id } } of rows) await ctx.db.tx(async (tx) => {
      const deal = await store.lockDeal(tx, dealId);
      const last = await latest(tx, id);
      if (!last || !OVER.includes(last.status) || store.frozen(deal)) return;
      const [tr] = await q(tx).select().from(t).where(eq(t.id, id));
      const account = await accounts.active(tr!.recipientId!, tx);
      if (!account) return;
      const same = account.id === last.payoutAccountId;
      if (same && (last.failureReason !== TRY_SAME_ACCOUNT || last.attempt >= MAX_SAME_ACCOUNT)) return;
      const row = await insert(tx, dealId, tr!, { attempt: last.attempt + 1, status: same ? 'queued' : 'moving', payoutAccountId: account.id });
      await audit(tx, ACTOR, 'retried', row, { after_reason: last.failureReason });
      await store.next(tx, 'payout', row.id, dealId);
      count('payout_retried');
    });
  };

  // ── Sending ─────────────────────────────────────────────────
  const claim = (id: Uuid) => ctx.db.tx(async (tx) => {
    const [found] = await q(tx).select().from(po).where(eq(po.id, id));
    if (!found) return null;
    if (store.frozen(await store.lockDeal(tx, found.dealId!))) return null;
    let [row] = await q(tx).select().from(po).where(eq(po.id, id)).for('update');
    if (!row || !['queued', 'moving', 'instructed'].includes(row.status)) return null;
    const read = async (account: Uuid) => (await q(tx).select().from(payoutAccounts).where(eq(payoutAccounts.id, account)))[0]!;
    let to = await read(row.payoutAccountId!);
    const again = row.status === 'instructed';
    if (!again && to.status === 'stopped') {
      // Its owner said this account isn't theirs, and nothing has gone to that bank yet. Wait for one that is.
      const safe = await accounts.active(row.recipientId!, tx);
      if (!safe) { store.alert('payout_account_stopped', { dealId: row.dealId }); return null; }
      // A move already begun finishes under its own keys first, so a stopped destination can't leave money half moved.
      if (row.status === 'queued') { [row] = await q(tx).update(po).set({ status: 'moving', payoutAccountId: safe.id, takeBackRef: null, resendRef: null }).where(eq(po.id, id)).returning(); to = safe; }
      else if (!row.takeBackRef) { [row] = await q(tx).update(po).set({ payoutAccountId: safe.id }).where(eq(po.id, id)).returning(); to = safe; }
    }
    if (row!.status === 'queued') await q(tx).update(po).set({ status: 'instructed' }).where(eq(po.id, id));
    const [tr] = await q(tx).select().from(t).where(eq(t.id, row!.transferId!));
    return { row: row!, to, from: await read(tr!.payoutAccountId!), again };
  });
  /** Old account → Kribb's balance → new account. Each half has its own key and its own saved reference. */
  const move = async (row: Payout, from: PayoutAccount, to: PayoutAccount): Promise<boolean> => {
    if (from.id !== to.id) {
      const [back, resend] = [`${row.idempotencyKey}:${from.id}:back`, `${row.idempotencyKey}:${from.id}:resend`];
      try {
        if (!row.takeBackRef) {
          const taken = await partner.findTransfer(back) ?? await partner.takeBack({ recipientAccountId: from.accountToken, amount: row.amount, idempotencyKey: back });
          await ctx.db.primary.update(po).set({ takeBackRef: taken.ref }).where(eq(po.id, row.id));
        }
        const sent = await partner.findTransfer(resend) ?? (await partner.release({ dealRef: row.reference!, transfers: [{ recipientAccountId: to.accountToken, amount: row.amount }], idempotencyKey: resend }))[0]!;
        row.resendRef = sent.ref;
      } catch (e) { if (!wasRejected(e)) throw e; store.alert('payout_move_rejected', { dealId: row.dealId }); return false; }
    }
    return ctx.db.tx(async (tx) => {
      const [moved] = await q(tx).update(po).set({ status: 'queued', resendRef: row.resendRef }).where(and(eq(po.id, row.id), eq(po.status, 'moving'))).returning();
      if (!moved) return false;
      await q(tx).update(t).set({ payoutAccountId: to.id }).where(eq(t.id, row.transferId!)); // where the money is now
      await audit(tx, ACTOR, 'moved', row, { status: 'queued' });
      return true;
    });
  };
  /** The money queue's `payout` step. Picks up wherever the last run stopped. */
  const send = async (id: Uuid): Promise<void> => {
    let c = await claim(id);
    if (c?.row.status === 'moving') c = await move(c.row, c.from, c.to) ? await claim(id) : null;
    if (!c || c.row.status === 'moving') return;
    const { row, to } = c;
    let sent: PartnerPayout;
    try {
      sent = (c.again ? await partner.findPayout(row.idempotencyKey) : null) ?? await partner.payout({ recipientAccountId: to.accountToken, amount: row.amount, idempotencyKey: row.idempotencyKey });
    } catch (e) {
      if (!wasRejected(e)) throw e;
      store.alert('payout_rejected', { dealId: row.dealId });
      return;
    }
    await ctx.db.tx(async (tx) => {
      const [saved] = await q(tx).update(po).set({ status: 'processing', partnerRef: sent.ref }).where(and(eq(po.id, id), eq(po.status, 'instructed'))).returning();
      if (!saved) return;
      await audit(tx, ACTOR, 'sent', { ...saved, status: 'instructed' }, { status: 'processing' });
      await ctx.emit(tx, { type: 'payout.sent', aggregate: 'payout', aggregateId: id, dealId: row.dealId, audience: [row.recipientId!], payload: { deal_id: row.dealId!, payout_id: id, amount: row.amount } });
      count('payout_sent');
    });
    if (sent.status !== 'processing') await settle(sent.ref, { type: 'partner', eventId: id });
  };

  // ── The bank's answer ───────────────────────────────────────
  const entries = (row: Payout, paid: boolean): Line[] => {
    const tag = { dealId: row.dealId };
    const payable = ACCOUNTS.payable(row.recipientRole as 'landlord' | 'agent', row.recipientId!);
    return paid ? [{ account: payable, debit: row.amount, ...tag }, { account: ACCOUNTS.partner, credit: row.amount, ...tag }] : [{ account: ACCOUNTS.partner, debit: row.amount, ...tag }, { account: payable, credit: row.amount, ...tag, memo: `reverses payout_paid:${row.id}` }];
  };
  const paid = async (tx: Tx, row: Payout, deal: DealView, by: Partner): Promise<void> => {
    await ledger.post(tx, { key: `payout_paid:${row.id}`, kind: 'payout_paid', entries: entries(row, true) }); // J4
    await q(tx).update(po).set({ status: 'paid', paidAt: ctx.clock.now() }).where(eq(po.id, row.id));
    await audit(tx, by, 'paid', row, { status: 'paid', amount: row.amount });
    await receipts.issue(tx, { kind: 'payout', sourceId: row.id, ownerId: row.recipientId!, lines: receipts.linesFor((await ctx.ports.terms.agreed(deal.id, tx))!, row.recipientRole as 'landlord' | 'agent'), total: row.amount });
    await ctx.emit(tx, { type: 'payout.paid', aggregate: 'payout', aggregateId: row.id, dealId: deal.id, audience: [row.recipientId!], payload: { deal_id: deal.id, payout_id: row.id, amount: row.amount } });
    count('payout_paid');
    await completeDeal(tx, deal.id, by);
  };
  /** T24 or T26 once the landlord and the agent have both been paid. Kribb's own share doesn't hold it up. */
  const completeDeal = async (tx: Tx, dealId: Uuid, by: Actor): Promise<void> => {
    const people = await q(tx).select({ id: t.id }).from(t).innerJoin(releases, eq(releases.id, t.releaseId)).where(and(eq(releases.dealId, dealId), inArray(t.recipientRole, ['landlord', 'agent'])));
    const done = new Set((await q(tx).select({ id: po.transferId }).from(po).where(and(eq(po.dealId, dealId), eq(po.status, 'paid')))).map((x) => x.id));
    if (people.length === 0 || people.some((x) => !done.has(x.id))) return;
    if (!(await store.tryTransition(tx, { dealId, event: 'all_payouts_paid', actor: by }))) return;
    await ctx.ports.listings.markLet((await store.deal(dealId, tx)).listingId, dealId, tx);
    await store.say(tx, dealId, 'settled');
  };
  const notPaid = async (tx: Tx, row: Payout, deal: DealView, now: PartnerPayout, by: Partner): Promise<void> => {
    const reason = now.failureReason ?? 'other';
    if (row.status === 'paid') { // the bank sent it back: the person is owed it again
      await ledger.post(tx, { key: `payout_returned:${row.id}`, kind: 'payout_returned', entries: entries(row, false) });
      store.alert('paid_payout_returned', { dealId: deal.id });
    }
    await q(tx).update(po).set({ status: now.status, failureReason: reason }).where(eq(po.id, row.id));
    await audit(tx, by, now.status, row, { status: now.status }, reason);
    await store.tryTransition(tx, { dealId: deal.id, event: 'payout_failed', actor: by }); // T25
    await store.say(tx, deal.id, 'payout_failed', { recipient: row.recipientRole as Role });
    await ctx.emit(tx, { type: 'payout.failed', aggregate: 'payout', aggregateId: row.id, dealId: deal.id, audience: [row.recipientId!], payload: { deal_id: deal.id, payout_id: row.id, reason } });
    count('payout_failed');
    if (reason === TRY_SAME_ACCOUNT && row.attempt >= MAX_SAME_ACCOUNT) store.alert('payout_keeps_failing', { dealId: deal.id });
  };
  const settle = async (ref: string, by: Partner): Promise<string> => {
    const now = await partner.getPayout(ref);
    if (now.status === 'processing') return 'waiting';
    return ctx.db.tx(async (tx) => {
      const [found] = await q(tx).select({ id: po.id, dealId: po.dealId }).from(po).where(eq(po.partnerRef, ref));
      if (!found) throw new Error('no payout has this reference yet'); // our own answer may still be on its way
      const deal = await store.lockDeal(tx, found.dealId!);
      const [row] = await q(tx).select().from(po).where(eq(po.id, found.id)).for('update');
      if (OVER.includes(row!.status) || (row!.status === 'paid' && now.status === 'paid')) return 'repeat';
      if (now.status === 'paid') await paid(tx, row!, deal, by);
      else await notPaid(tx, row!, deal, now, by);
      return now.status;
    });
  };

  // ── settlement.resume and account activation ────────────────
  const unfinished = () => ctx.db.primary.select().from(po).where(inArray(po.status, ['queued', 'moving', 'instructed', 'processing'])).orderBy(asc(po.id)).limit(500);
  /** Deals where someone is owed a payout and has no live attempt, or none that can be sent. */
  const needingAccount = async (recipientId?: Uuid): Promise<Uuid[]> => {
    const later = alias(po, 'later');
    const rows = await ctx.db.primary.selectDistinct({ id: po.dealId }).from(po).where(and(
      inArray(po.status, ['pending_release', ...OVER]), recipientId ? eq(po.recipientId, recipientId) : undefined,
      notExists(ctx.db.primary.select({ one: sql`1` }).from(later).where(and(eq(later.transferId, po.transferId), sql`${later.attempt} > ${po.attempt}`))),
    )).limit(500);
    return rows.map((x) => x.id!);
  };
  return { wait, queue, retryFailed, send, settle, unfinished, needingAccount, completeDeal };
};
export type Payouts = ReturnType<typeof createPayouts>;

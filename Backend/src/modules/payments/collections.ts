import { and, asc, eq, inArray, lte, or } from 'drizzle-orm';
import { z } from 'zod';
import type { Collection } from '../../contracts/adapters.js';
import type { Actor, DealView, Kobo, PaymentsPort, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { ProviderError } from '../../adapters/guard.js';
import { q, schema } from '../../platform/db/index.js';
import { AppError, fail } from '../../platform/errors/index.js';
import { newId } from '../../platform/ids.js';
import { splitInclusive } from '../../platform/money/index.js';
import { addMinutes } from '../../platform/time/index.js';
import { ACCOUNTS, type Ledger } from './ledger.js';
import { namesMatch } from './names.js';
import type { Receipts } from './receipts.js';
import type { Refunds } from './refunds.js';
import { system, type Partner, type Payment, type Store, type User } from './store.js';

const { payments: p, paymentReports } = schema;
export type Method = 'bank_transfer' | 'card';
/** Money may still arrive on these. */
const OPEN = ['awaiting_transfer', 'processing'];
export type Misfit = 'wrong_amount' | 'duplicate' | 'late' | 'name_mismatch' | 'unknown_payment';
type Reservation = Payment & { payerName: string };
class DryRun extends Error {}

/** Asking for the money, and deciding what to do with whatever arrives. */
export const createCollections = (ctx: AppContext, s: { store: Store; ledger: Ledger; receipts: Receipts; refunds: Refunds }) => {
  const { store, ledger, receipts, refunds } = s;
  const { payment: partner } = ctx.adapters;
  const count = (event: string) => ctx.telemetry.payments.inc({ event });
  const audit = (tx: Tx, actor: Actor, action: string, r: Payment, after: object, reason?: string) =>
    ctx.audit(tx, { actor, action: `payment.${action}`, entity: { type: 'payment', id: r.id }, before: { status: r.status }, after, evidence: { deal_id: r.dealId }, ...(reason ? { reason } : {}) });
  const set = async (tx: Tx, r: Payment, fields: Partial<typeof p.$inferInsert>): Promise<Payment> => (await q(tx).update(p).set(fields).where(eq(p.id, r.id)).returning())[0]!;
  const payerName = async (userId: Uuid): Promise<string> => {
    const [legal, user] = await Promise.all([ctx.ports.identity.verifiedLegalName(userId), ctx.ports.identity.getUser(userId)]);
    if (!user) throw fail('NOT_FOUND');
    return legal ?? `${user.firstName} ${user.lastName}`;
  };

  // ── Starting ────────────────────────────────────────────────
  /** Leaves nothing behind when the partner certainly has nothing either. */
  const forget = (r: Payment) => ctx.db.primary.delete(p).where(and(eq(p.id, r.id), eq(p.status, 'reserved')));
  /** The one partner call made inside a request. The row was reserved first, so a lost answer can be looked up under the same key. */
  const askPartner = async (r: Reservation): Promise<Collection> => {
    const key = r.idempotencyKey;
    try {
      return await partner.createCollection({ reference: r.id, amount: r.amount, method: r.method as Method, payerName: r.payerName, expiresAt: r.expiresAt!, idempotencyKey: key });
    } catch (e) {
      if (!(e instanceof ProviderError)) throw e;
      if (e.outcomeUnknown) {
        const found = await partner.findCollection(key).catch(() => undefined);
        if (found) return found;
        if (found === undefined) throw e; // still unknown: the row stays, and the next try or payments.poll_stuck settles it
      }
      await forget(r);
      throw e;
    }
  };
  const opened = (c: Collection): Partial<typeof p.$inferInsert> => ({ status: 'awaiting_transfer', partnerRef: c.ref, virtualAccount: c.virtualAccount ?? null, checkoutUrl: c.checkoutUrl ?? null });
  const assertOpenForPayments = async (): Promise<void> => {
    const custody = await ctx.openPolicies.custody.liveCollectionAllowed();
    if (!custody.allowed) throw fail('PARTNER_UNAVAILABLE', { reason: 'not_open_yet' });
    const { status, until } = await ctx.windows.current();
    if (status === 'payments_paused') throw fail('MAINTENANCE', { until: until?.toISOString() ?? null });
  };

  const reserveForDeal = async (tx: Tx, actor: User, dealId: Uuid, i: { method: Method; termsVersion: number; key: string }): Promise<Reservation | Payment> => {
    const deal = await store.lockDeal(tx, dealId);
    await store.authorize(actor, 'terms.agree_and_pay', deal, { tx });
    const [mine] = await q(tx).select().from(p).where(eq(p.idempotencyKey, i.key));
    if (mine && mine.status !== 'reserved') return mine; // it worked last time, and only the answer was lost
    // Every rule of T10, checked before the partner is asked and undone again: if the partner is down, nothing has changed.
    await q(tx).transaction(async (nested) => {
      await ctx.transitionDeal(nested as unknown as Tx, { dealId, event: 'payment_started', actor, context: { termsVersion: i.termsVersion } });
      throw new DryRun();
    }).catch((e: unknown) => { if (!(e instanceof DryRun)) throw e; });
    const terms = (await ctx.ports.terms.agreed(dealId, tx))!;
    const name = await payerName(actor.id);
    const [waiting] = await q(tx).select().from(p).where(and(eq(p.dealId, dealId), eq(p.status, 'reserved'))).for('update');
    if (waiting && waiting.method === i.method && waiting.termsVersion === terms.version && waiting.amount === terms.renterTotal) return { ...waiting, payerName: name };
    if (waiting) await set(tx, waiting, { status: 'failed', failureReason: 'replaced' }); // nobody was ever shown its account
    const [row] = await q(tx).insert(p).values({
      id: newId(), purpose: 'deal', dealId, termsVersion: terms.version, payerId: actor.id, amount: terms.renterTotal, method: i.method, status: 'reserved', partner: 'payment',
      expiresAt: await ctx.windows.effectiveDeadline(deal.payBy!, { tx }), idempotencyKey: i.key, createdAt: ctx.clock.now(),
    }).returning();
    return { ...row!, payerName: name };
  };
  /** T10. The amount comes from the agreed terms, never from the caller. */
  const start = async (actor: User, dealId: Uuid, i: { method: Method; termsVersion: number; key: string }): Promise<Payment> => {
    const row = await ctx.db.tx(async (tx) => reserveForDeal(tx, actor, dealId, { ...i, key: `start:${actor.id}:${i.key}` }));
    if (!('payerName' in row)) return row;
    await assertOpenForPayments().catch(async (e: unknown) => { await forget(row); throw e; });
    const c = await askPartner(row);
    try {
      return await ctx.db.tx(async (tx) => {
        await store.lockDeal(tx, dealId);
        const now = await store.lockPayment(tx, row.id);
        if (now.status !== 'reserved') return now; // the same tap, twice
        await ctx.transitionDeal(tx, { dealId, event: 'payment_started', actor, context: { termsVersion: i.termsVersion } });
        const next = await set(tx, now, opened(c));
        await audit(tx, actor, 'started', now, { status: next.status, amount: next.amount, method: next.method });
        count('started');
        return next;
      });
    } catch (e) {
      // The terms or the deal changed while the partner answered. Nobody has seen this account; money that still reached it would be sent back.
      if (e instanceof AppError) await ctx.db.primary.update(p).set({ status: 'failed', failureReason: 'deal_changed', partnerRef: c.ref }).where(and(eq(p.id, row.id), eq(p.status, 'reserved')));
      throw e;
    }
  };
  /** For passes, packs and seats (07). A deal is paid for only through start(). */
  const startCollection: PaymentsPort['startCollection'] = async (i) => {
    if (i.purpose === 'deal') throw new Error('a deal is paid for from its agreed terms');
    const key = `purchase:${i.idempotencyKey}`;
    await assertOpenForPayments();
    await ctx.db.primary.insert(p).values({ id: newId(), purpose: i.purpose, purchaseId: i.sourceId, payerId: i.payerId, amount: i.amount, method: i.method, status: 'reserved', partner: 'payment', expiresAt: i.expiresAt, idempotencyKey: key, createdAt: ctx.clock.now() }).onConflictDoNothing();
    const [row] = await ctx.db.primary.select().from(p).where(eq(p.idempotencyKey, key));
    let done = row!;
    if (done.status === 'reserved') {
      const c = await askPartner({ ...done, payerName: await payerName(i.payerId) });
      done = await ctx.db.tx(async (tx) => { const now = await store.lockPayment(tx, done.id); return now.status === 'reserved' ? set(tx, now, opened(c)) : now; });
      count('started');
    }
    return { paymentId: done.id, status: done.status, ...(done.virtualAccount ? { virtualAccount: done.virtualAccount } : {}), ...(done.checkoutUrl ? { checkoutUrl: done.checkoutUrl } : {}) };
  };

  // ── What arrived ────────────────────────────────────────────
  /** J8: money that belongs to no open payment. It never touches the deal, and all of it goes back. */
  const misfit = async (tx: Tx, c: Collection, origin: Payment | null, reason: Misfit, by: Partner): Promise<string> => {
    const amount = c.amountReceived!;
    const [row] = await q(tx).insert(p).values({
      id: newId(), purpose: 'unmatched', dealId: origin?.dealId ?? null, payerId: origin?.payerId ?? null, amount, method: origin?.method ?? 'bank_transfer', status: 'confirmed', partner: 'payment',
      partnerRef: origin?.partnerRef === c.ref ? null : c.ref, originPaymentId: origin?.id ?? null, failureReason: reason, idempotencyKey: `unmatched:${c.ref}`, confirmedAt: ctx.clock.now(), createdAt: ctx.clock.now(),
    }).onConflictDoNothing().returning();
    if (!row) return 'repeat';
    await ledger.post(tx, { key: `unmatched:${row.id}`, kind: 'unmatched_in', entries: [{ account: ACCOUNTS.partner, debit: amount, paymentId: row.id }, { account: ACCOUNTS.suspense(row.id), credit: amount, paymentId: row.id, memo: reason }] });
    await audit(tx, by, 'unmatched', row, { status: 'confirmed', amount }, reason);
    await refunds.sendBack(tx, row, reason, by);
    store.alert(`unmatched_${reason}`, { dealId: origin?.dealId ?? null, paymentId: row.id });
    count(`unmatched_${reason}`);
    return `unmatched_${reason}`;
  };
  /** T13 before pay-by, T14 after it. */
  const giveUp = async (tx: Tx, deal: DealView, event: 'payment_failed' | 'payment_returned', by: Partner, reason: string): Promise<void> => {
    if (deal.status !== 'PAYMENT_PROCESSING') return;
    const { to } = await ctx.transitionDeal(tx, { dealId: deal.id, event, actor: by, context: { reason } });
    if (to === 'PAYMENT_EXPIRED') await ctx.ports.listings.releaseHold(deal.listingId, deal.id, tx);
    await store.say(tx, deal.id, 'payment_not_received', { reason });
  };
  const closeUnpaid = async (tx: Tx, r: Payment, status: 'failed' | 'returned' | 'expired', reason: string, by: Actor): Promise<void> => {
    await set(tx, r, { status, failureReason: reason });
    await audit(tx, by, status, r, { status }, reason);
    if (r.purpose !== 'unmatched') await ctx.emit(tx, { type: 'payment.failed', aggregate: 'payment', aggregateId: r.id, dealId: r.dealId, audience: r.payerId ? [r.payerId] : [], payload: { payment_id: r.id, deal_id: r.dealId, purpose: r.purpose as 'deal', reason } });
    count(status);
  };

  const confirmDeal = async (tx: Tx, r: Payment, deal: DealView, received: Kobo, by: Partner): Promise<void> => {
    const { id: dealId } = deal;
    // The guard on T12 compares the amount with the agreed terms again.
    await ctx.transitionDeal(tx, { dealId, event: 'payment_confirmed', actor: by, context: { payment: { amount: received, payerNameMatch: true } } });
    await set(tx, r, { status: 'confirmed', payerNameMatch: true, confirmedAt: ctx.clock.now() });
    await ledger.post(tx, { key: `collect:${r.id}`, kind: 'collect', entries: [{ account: ACCOUNTS.partner, debit: received, dealId, paymentId: r.id }, { account: ACCOUNTS.held(dealId), credit: received, dealId, paymentId: r.id }] });
    await ctx.ports.listings.markUnavailable(deal.listingId, dealId, tx);
    await receipts.issue(tx, { kind: 'payment', sourceId: r.id, ownerId: r.payerId!, lines: receipts.linesFor((await ctx.ports.terms.agreed(dealId, tx))!, 'renter'), total: received });
    await audit(tx, by, 'confirmed', r, { status: 'confirmed', amount: received });
    await store.say(tx, dealId, 'payment_confirmed');
    await ctx.emit(tx, { type: 'payment.confirmed', aggregate: 'payment', aggregateId: r.id, dealId, audience: await store.audience(dealId, tx), payload: { payment_id: r.id, deal_id: dealId, purpose: 'deal', source_id: dealId, amount: received } });
    count('confirmed');
  };
  /** J11. 07 starts the pass, pack or seat from the event. */
  const confirmPurchase = async (tx: Tx, r: Payment, received: Kobo, by: Partner): Promise<void> => {
    await set(tx, r, { status: 'confirmed', confirmedAt: ctx.clock.now() });
    const { net, tax } = splitInclusive(received, await ctx.config.getConfig('vat.rate_bps', ctx.clock.now()));
    await ledger.post(tx, { key: `purchase:${r.id}`, kind: 'purchase', entries: [{ account: ACCOUNTS.partner, debit: received, paymentId: r.id }, { account: 'revenue:passes', credit: net, paymentId: r.id }, { account: 'vat:passes', credit: tax, paymentId: r.id }] });
    await receipts.issue(tx, { kind: 'pass', sourceId: r.id, ownerId: r.payerId!, lines: [{ code: r.purpose, label: { pass: 'Pass', boost_pack: 'Boost credits', seat: 'Team seat' }[r.purpose] ?? r.purpose, amount: received }], total: received });
    await audit(tx, by, 'confirmed', r, { status: 'confirmed', amount: received });
    await ctx.emit(tx, { type: 'payment.confirmed', aggregate: 'payment', aggregateId: r.id, audience: [r.payerId!], payload: { payment_id: r.id, deal_id: null, purpose: r.purpose as 'pass', source_id: r.purchaseId!, amount: received } });
    count('confirmed');
  };

  const arrived = async (tx: Tx, c: Collection, r: Payment, deal: DealView | null, by: Partner): Promise<string> => {
    const received = c.amountReceived;
    if (received === null) throw new Error('confirmed without an amount');
    if (r.status === 'confirmed') {
      if (received !== r.amount) store.alert('confirmed_amount_changed', { dealId: r.dealId, paymentId: r.id });
      return 'repeat';
    }
    if (!OPEN.includes(r.status)) return misfit(tx, c, r, 'late', by); // E3, E28
    if (received !== r.amount) { // E1
      await closeUnpaid(tx, r, 'failed', 'wrong_amount', by);
      if (deal) await giveUp(tx, deal, 'payment_returned', by, 'wrong_amount');
      return misfit(tx, c, r, 'wrong_amount', by);
    }
    if (!deal) { await confirmPurchase(tx, r, received, by); return 'confirmed'; }
    // The partner compares names. If it couldn't, we do; if nobody can, the answer is no (E5).
    if (!(c.payerNameMatch ?? (c.payerName !== null && namesMatch(c.payerName, await payerName(deal.renterId))))) {
      await closeUnpaid(tx, r, 'failed', 'name_mismatch', by);
      await giveUp(tx, deal, 'payment_returned', by, 'name_mismatch');
      return misfit(tx, c, r, 'name_mismatch', by);
    }
    if (deal.status !== 'PAYMENT_PROCESSING') { await closeUnpaid(tx, r, 'failed', 'late', by); return misfit(tx, c, r, 'late', by); }
    await confirmDeal(tx, r, deal, received, by);
    return 'confirmed';
  };

  /**
   * Applies what the partner says about a payment now. Webhooks and polling both end here, and neither is believed:
   * `c` was just read from the partner. Running it again, or late, changes nothing (E4).
   */
  const apply = (c: Collection, by: Partner): Promise<string> => ctx.db.tx(async (tx) => {
    const known = (await q(tx).select().from(p).where(eq(p.partnerRef, c.ref)))[0]
      ?? (z.uuid().safeParse(c.reference).success ? await store.payment(c.reference!, tx) : null);
    if (!known) return c.status === 'confirmed' ? misfit(tx, c, null, 'unknown_payment', by) : 'ignored';
    const deal = known.dealId ? await store.lockDeal(tx, known.dealId) : null;
    const r = await store.lockPayment(tx, known.id);
    if (r.status === 'reserved') throw new Error('this payment is still being started'); // try again shortly
    if (r.partnerRef !== c.ref) return c.status === 'confirmed' ? misfit(tx, c, r, 'duplicate', by) : 'ignored'; // E2
    if (c.status === 'confirmed') return arrived(tx, c, r, deal, by);
    if (r.status === 'confirmed' && c.status === 'returned') { store.alert('confirmed_payment_reversed', { dealId: r.dealId, paymentId: r.id }); return 'needs_finance'; }
    if (!OPEN.includes(r.status)) return 'passed';
    if (c.status === 'processing') {
      if (r.status === 'processing') return 'repeat';
      await set(tx, r, { status: 'processing', processingSince: ctx.clock.now() });
      count('processing');
      return 'processing';
    }
    if (c.status === 'awaiting_transfer') return 'waiting';
    const reason = c.failureReason ?? c.status;
    await closeUnpaid(tx, r, c.status, reason, by);
    if (deal) await giveUp(tx, deal, c.status === 'returned' ? 'payment_returned' : 'payment_failed', by, reason);
    return c.status;
  });

  // ── Waiting ─────────────────────────────────────────────────
  /** Nothing was signed when we ask ourselves, so the audit trail names the payment instead of an event. */
  const asked = (r: Payment): Partner => ({ type: 'partner', eventId: r.id });
  const poll = async (r: Payment): Promise<string> => apply(await partner.getCollection(r.partnerRef!), asked(r));
  /** One payment's trouble never stops the rest. */
  const each = async <T extends { id: Uuid }>(rows: T[], work: (r: T) => Promise<unknown>): Promise<void> => {
    for (const r of rows) await work(r).catch((e: unknown) => ctx.logger.warn('payment check failed', { payment_id: r.id, error_name: e instanceof Error ? e.name : typeof e }));
  };

  /** payments.expire. No payment in progress: T11. An account nobody paid into: ask once, then T14 (G-09). Money on its way keeps the deal (G-08). */
  const expireDeals = async (): Promise<void> => {
    const now = ctx.clock.now();
    const due = async (status: 'AWAITING_PAYMENT' | 'PAYMENT_PROCESSING') => (await ctx.ports.deals.idsInStatus([status], { payByBefore: now })).map((id) => ({ id }));
    const actor = system('payments.expire');
    await each(await due('AWAITING_PAYMENT'), ({ id }) => ctx.db.tx(async (tx) => {
      const deal = await store.lockDeal(tx, id);
      if (!(await store.tryTransition(tx, { dealId: id, event: 'pay_by_passed', actor }))) return; // paid meanwhile, or a window moved the deadline (E23)
      await q(tx).update(p).set({ status: 'failed', failureReason: 'deal_expired' }).where(and(eq(p.dealId, id), eq(p.status, 'reserved')));
      await ctx.ports.listings.releaseHold(deal.listingId, id, tx);
      await store.say(tx, id, 'payment_time_ended');
    }));
    await each(await due('PAYMENT_PROCESSING'), async ({ id }) => {
      const [r] = await ctx.db.primary.select().from(p).where(and(eq(p.dealId, id), eq(p.status, 'awaiting_transfer')));
      if (!r || now < (await ctx.windows.effectiveDeadline((await store.deal(id)).payBy!))) return;
      if ((await poll(r)) !== 'waiting') return;
      await ctx.db.tx(async (tx) => {
        const deal = await store.lockDeal(tx, id);
        const row = await store.lockPayment(tx, r.id);
        if (row.status !== 'awaiting_transfer' || !(await store.tryTransition(tx, { dealId: id, event: 'payment_unpaid', actor }))) return;
        await closeUnpaid(tx, row, 'expired', 'not_paid_in_time', actor);
        await ctx.ports.listings.releaseHold(deal.listingId, id, tx);
        await store.say(tx, id, 'payment_time_ended');
      });
    });
  };
  /** E28: a pass's account closes after its own time, without a deal. */
  const expirePurchases = async (): Promise<void> => {
    const rows = await ctx.db.primary.select().from(p).where(and(inArray(p.purpose, ['pass', 'boost_pack', 'seat']), eq(p.status, 'awaiting_transfer'), lte(p.expiresAt, ctx.clock.now())));
    await each(rows, async (r) => {
      if ((await poll(r)) !== 'waiting') return;
      await ctx.db.tx(async (tx) => { const row = await store.lockPayment(tx, r.id); if (row.status === 'awaiting_transfer') await closeUnpaid(tx, row, 'expired', 'not_paid_in_time', system('payments.expire')); });
    });
  };
  const expireDue = async (): Promise<void> => { await expireDeals(); await expirePurchases(); };

  /** payments.poll_stuck. Also asks about accounts nobody seems to have paid into, in case a webhook was lost, and settles starts that died halfway. */
  const pollStuck = async (): Promise<void> => {
    const now = ctx.clock.now();
    const wait = await ctx.config.getConfig('payment.follow_up_minutes', now);
    const before = (minutes: number) => addMinutes(now, -minutes);
    const rows = await ctx.db.primary.select().from(p).where(or(
      and(eq(p.status, 'processing'), lte(p.processingSince, before(wait.ask_partner))), and(inArray(p.status, ['awaiting_transfer', 'reserved']), lte(p.createdAt, before(wait.ask_partner))),
    )).orderBy(asc(p.createdAt)).limit(500);
    await each(rows, async (r) => {
      if (r.status === 'reserved') {
        const c = await partner.findCollection(r.idempotencyKey);
        await ctx.db.primary.update(p).set({ status: 'failed', failureReason: 'never_started', ...(c ? { partnerRef: c.ref } : {}) }).where(and(eq(p.id, r.id), eq(p.status, 'reserved')));
        return;
      }
      // The people waiting are told even while the partner can't be reached.
      const answer = await poll(r).catch(() => 'unknown');
      if (!['repeat', 'unknown'].includes(answer) || !r.processingSince) return;
      const [tellRenter, tellFinance] = [!r.renterToldAt && r.processingSince <= before(wait.tell_renter), !r.financeToldAt && r.processingSince <= before(wait.tell_finance)];
      if (!tellRenter && !tellFinance) return;
      await ctx.db.tx(async (tx) => {
        await set(tx, r, { ...(tellRenter ? { renterToldAt: now } : {}), ...(tellFinance ? { financeToldAt: now } : {}) });
        if (tellRenter) await ctx.emit(tx, { type: 'payment.delayed', aggregate: 'payment', aggregateId: r.id, dealId: r.dealId, audience: [r.payerId!], payload: { payment_id: r.id, deal_id: r.dealId } });
      });
      if (tellFinance) store.alert('payment_stuck', { dealId: r.dealId, paymentId: r.id });
    });
  };

  /** A bank is taking a card payment back. A person decides what happens; no money moves here. */
  const disputed = (ref: string, by: Partner): Promise<string> => ctx.db.tx(async (tx) => {
    const [r] = await q(tx).select().from(p).where(eq(p.partnerRef, ref));
    if (!r) { store.alert('card_dispute_unknown'); return 'needs_finance'; }
    if (r.dealId) {
      await store.lockDeal(tx, r.dealId);
      await ctx.ports.cases.open({ kind: 'payment', dealId: r.dealId, ...(r.payerId ? { subjectUserId: r.payerId } : {}), raisedBy: by, note: 'The bank opened a dispute on this card payment.' }, tx);
    }
    await audit(tx, by, 'disputed', r, { status: r.status });
    store.alert('card_dispute', { dealId: r.dealId, paymentId: r.id });
    count('disputed');
    return 'disputed';
  });

  // ── The renter ──────────────────────────────────────────────
  const read = async (actor: User, id: Uuid): Promise<Payment> => {
    const r = await store.payment(id);
    if (r?.payerId !== actor.id || r.purpose === 'unmatched') throw fail('NOT_FOUND');
    return r;
  };
  /** FR-11.6. Finance sees it; it changes nothing by itself. */
  const report = async (tx: Tx, actor: User, id: Uuid, i: { reason: string; details: string | null }): Promise<Uuid> => {
    const r = await read(actor, id);
    const reportId = newId();
    await q(tx).insert(paymentReports).values({ id: reportId, paymentId: r.id, dealId: r.dealId, userId: actor.id, reason: i.reason, details: i.details, status: 'open', createdAt: ctx.clock.now() });
    await ctx.audit(tx, { actor, action: 'payment.reported', entity: { type: 'payment', id: r.id }, after: { report_id: reportId, reason: i.reason } });
    store.alert('payment_reported', { dealId: r.dealId, paymentId: r.id });
    count('reported');
    return reportId;
  };
  return { start, startCollection, apply, expireDue, pollStuck, disputed, read, report };
};
export type Collections = ReturnType<typeof createCollections>;

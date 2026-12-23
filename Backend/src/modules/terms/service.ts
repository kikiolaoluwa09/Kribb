import type { DealStatus, DealView, Kobo, ListingForDeal, TermsPort, TermsView, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { assertRentAllowed } from '../../domain/deal/guards.js';
import { TERMINAL } from '../../domain/deal/states.js';
import { fail, invalidField } from '../../platform/errors/index.js';
import { assertVersion } from '../../platform/http/request.js';
import { addDays, addHours, lagosDate } from '../../platform/time/index.js';
import { CommissionAboveCapError, amountOf } from './fee-engine.js';
import { readLines } from './snapshot.js';
import { toView, type Price, type Store, type User, type Version } from './store.js';

/** Fields left out stay as they are. */
export interface Wanted { annualRent?: Kobo | undefined; cautionDeposit?: Kobo | undefined; moveInOn?: string | undefined }
export interface Outcome { deal: DealView; row: Version }

/**
 * Every change to a deal's terms. Each path that needs both locks takes the listing first, then the deal, as T6 does.
 * `deals.current_terms_version` is the version in force. A renter's proposal is a later version that isn't in force,
 * which is why the agreed one can still be paid while the landlord thinks (G-11).
 */
export const createTerms = (ctx: AppContext, store: Store) => {
  const { deals, listings } = ctx.ports;

  // ── Locks and shared checks ─────────────────────────────────
  const lockDeal = async (tx: Tx, actor: User, action: 'terms.accept' | 'terms.agree_and_pay', dealId: Uuid): Promise<DealView> => {
    const deal = await deals.get(dealId, tx);
    if (!deal) throw fail('NOT_FOUND');
    await store.authorize(actor, action, deal, { tx });
    return deals.lock(dealId, tx);
  };
  const lockBoth = async (tx: Tx, actor: User, dealId: Uuid): Promise<{ deal: DealView; listing: ListingForDeal }> => {
    const deal = await deals.get(dealId, tx); // a deal never changes home, landlord or renter
    if (!deal) throw fail('NOT_FOUND');
    await store.authorize(actor, 'terms.accept', deal, { tx });
    const listing = await listings.lock(deal.listingId, tx);
    return { listing, deal: await deals.lock(dealId, tx) };
  };
  const moved = (deal: DealView, details: object = {}) => fail('STATE_CHANGED', { current_state: deal.status, ...details });
  /** E21: nothing moves towards a payment while the home is being checked. */
  const assertNotReported = (deal: DealView, listing: ListingForDeal | null) => {
    if (deal.heldForReportAt || !listing || listing.pauseReason === 'report') throw moved(deal, { held_for_report: true });
  };
  const assertCanStillPay = async (deal: DealView, tx: Tx) => {
    if (deal.payBy && ctx.clock.now() >= (await ctx.windows.effectiveDeadline(deal.payBy, { tx }))) throw moved(deal, { pay_by: 'passed' });
  };
  /** People agree to a document, so it has to exist. */
  const assertAgreementReady = (deal: DealView, row: Version) => { if (!row.agreementDocKey) throw moved(deal, { agreement: 'being_prepared' }); };
  const assertCurrent = (deal: DealView, row: Version) => { if (row.version !== deal.currentTermsVersion) throw fail('TERMS_CHANGED', { current_version: deal.currentTermsVersion }); };
  const assertPending = (deal: DealView, row: Version) => {
    if (row.status === 'superseded') throw fail('TERMS_CHANGED', { current_version: deal.currentTermsVersion });
    if (row.status !== 'pending_landlord') throw moved(deal, { terms: row.status });
  };
  const priceOf = (row: Version): Price => {
    const lines = readLines(row.lines);
    return { annualRent: amountOf(lines, 'annual_rent'), cautionDeposit: amountOf(lines, 'caution_deposit'), moveInOn: row.tenancyStart! };
  };
  /** The same limits as an offer (R23), for whichever side asks. */
  const newPrice = async (base: Version, listing: ListingForDeal, wanted: Wanted): Promise<Price> => {
    const now = ctx.clock.now();
    const old = priceOf(base);
    const next: Price = { annualRent: wanted.annualRent ?? old.annualRent, cautionDeposit: wanted.cautionDeposit ?? old.cautionDeposit, moveInOn: wanted.moveInOn ?? old.moveInOn };
    if (next.annualRent === old.annualRent && next.cautionDeposit === old.cautionDeposit && next.moveInOn === old.moveInOn) throw invalidField('terms', 'nothing_changed');
    if (next.annualRent !== old.annualRent) await assertRentAllowed({ config: ctx.config, now }, listing, next.annualRent);
    if (next.moveInOn !== old.moveInOn) {
      const days = await ctx.config.getConfig('bid.move_in_days', now);
      if (next.moveInOn < lagosDate(addDays(now, days.min))) throw invalidField('move_in_on', 'too_soon');
      if (next.moveInOn > lagosDate(addDays(now, days.max))) throw invalidField('move_in_on', 'too_far_ahead');
    }
    return next;
  };
  const done = async (tx: Tx, row: Version): Promise<Outcome> => ({ row, deal: (await deals.get(row.dealId, tx))! });
  const system = { type: 'system', job: 'terms.build' } as const;

  // ── First terms ─────────────────────────────────────────────
  /** Called in the transaction that accepts a bid. The caller has moved the deal and holds its lock. */
  const buildForDeal: TermsPort['buildForDeal'] = async (dealId, by, tx) => {
    const deal = await deals.lock(dealId, tx);
    if (deal.status !== 'TERMS_PENDING_LANDLORD') throw moved(deal);
    const [bid, listing] = [await deals.acceptedBid(dealId, tx), await listings.getForDeal(deal.listingId, tx)];
    if (!bid || !listing) throw moved(deal, { terms: 'no_accepted_price' });
    // A deposit the landlord set in an earlier round stands. Otherwise it is the listing's.
    const earlier = await store.latestBy(dealId, 'landlord', tx);
    await store.supersede(tx, system, [await store.pending(dealId, tx)]);
    try {
      const row = await store.write(tx, system, deal, by, { annualRent: bid.annualRent, moveInOn: bid.moveInOn, cautionDeposit: earlier ? priceOf(earlier).cautionDeposit : listing.cautionDeposit });
      await deals.patch(dealId, { currentTermsVersion: row.version, moveInOn: bid.moveInOn }, tx);
      return toView(row);
    } catch (e) { throw reported(e, dealId); }
  };
  /** A cap is for staff to sort out, so they are told: the person who tapped the button can't fix it. */
  const reported = (e: unknown, dealId: Uuid): unknown => {
    if (e instanceof CommissionAboveCapError) {
      ctx.telemetry.terms.inc({ event: 'refused_commission_cap' });
      ctx.logger.error(e.message, { deal_id: dealId });
    }
    return e;
  };

  // ── The landlord ────────────────────────────────────────────
  const approve = async (tx: Tx, actor: User, dealId: Uuid, version: number, expected?: number): Promise<Outcome> => {
    const { deal, listing } = await lockBoth(tx, actor, dealId);
    if (expected !== undefined) assertVersion(expected, deal.version);
    const row = await store.get(dealId, version, tx);
    if (deal.status !== 'TERMS_PENDING_LANDLORD' && deal.status !== 'AWAITING_PAYMENT') throw moved(deal);
    assertPending(deal, row);
    assertNotReported(deal, listing);
    assertAgreementReady(deal, row);
    const now = ctx.clock.now();

    if (deal.status === 'AWAITING_PAYMENT') { // the renter's proposal
      await assertCanStillPay(deal, tx);
      await store.supersede(tx, actor, [await store.get(dealId, deal.currentTermsVersion!, tx)]);
      await ctx.transitionDeal(tx, { dealId, event: 'terms_changed', actor, context: { termsVersion: version } });
      const next = await store.mark(tx, actor, row, 'approved', 'approved', { landlordApprovedAt: now });
      await deals.patch(dealId, { currentTermsVersion: version, moveInOn: row.tenancyStart, ...(await restartedPayBy(tx, deal)) }, tx);
      await store.changed(tx, dealId, version, 'proposal_approved');
      return done(tx, next);
    }

    assertCurrent(deal, row);
    // T6 checks the payout account and that no other deal holds the home. The unique index backs it up (E13).
    await ctx.transitionDeal(tx, { dealId, event: 'landlord_approved', actor, context: { termsVersion: version } });
    const payBy = addHours(now, await ctx.config.getConfig('deal.pay_by_hours', now));
    await listings.hold(deal.listingId, dealId, payBy, tx);
    const next = await store.mark(tx, actor, row, 'approved', 'approved', { landlordApprovedAt: now });
    await deals.patch(dealId, { payBy }, tx);
    await ctx.emit(tx, { type: 'payment.due', aggregate: 'deal', aggregateId: dealId, dealId, audience: [deal.renterId], payload: { deal_id: dealId, version, pay_by: payBy.toISOString() } });
    await deals.systemMessage(dealId, 'system', { event: 'terms_approved', version }, tx);
    return done(tx, next);
  };
  /** G-10: off unless config says otherwise. The hold moves with it. */
  const restartedPayBy = async (tx: Tx, deal: DealView): Promise<{ payBy?: Date }> => {
    const now = ctx.clock.now();
    if (!(await ctx.config.getConfig('deal.terms_change_restarts_pay_by', now))) return {};
    const payBy = addHours(now, await ctx.config.getConfig('deal.pay_by_hours', now));
    await listings.hold(deal.listingId, deal.id, payBy, tx);
    return { payBy };
  };

  /** T7 before approval: back to negotiating. T8 after it: writing the terms is the landlord's approval of them, and the renter must agree again. */
  const change = async (tx: Tx, actor: User, dealId: Uuid, wanted: Wanted, expected: number): Promise<Outcome> => {
    const { deal, listing } = await lockBoth(tx, actor, dealId);
    const approved = deal.status === 'AWAITING_PAYMENT';
    if (!approved && deal.status !== 'TERMS_PENDING_LANDLORD') throw moved(deal);
    assertVersion(expected, deal.version);
    assertNotReported(deal, listing);
    if (approved) await assertCanStillPay(deal, tx);
    const base = await store.get(dealId, deal.currentTermsVersion!, tx);
    const price = await newPrice(base, listing, wanted);
    const proposal = await store.pending(dealId, tx);
    await store.supersede(tx, actor, [base, proposal?.version === base.version ? null : proposal]);
    const row = await store.write(tx, actor, deal, 'landlord', price, approved ? ctx.clock.now() : null).catch((e: unknown) => { throw reported(e, dealId); });
    await ctx.transitionDeal(tx, { dealId, event: approved ? 'terms_changed' : 'landlord_changed', actor, context: { termsVersion: row.version } });
    await deals.patch(dealId, { currentTermsVersion: row.version, moveInOn: price.moveInOn, ...(approved ? await restartedPayBy(tx, deal) : {}) }, tx);
    await store.changed(tx, dealId, row.version, 'landlord_changed');
    return done(tx, row);
  };

  /** Before approval this sends the deal back to negotiating (T7). After it, it only turns down what the renter proposed (E25). */
  const reject = async (tx: Tx, actor: User, dealId: Uuid, version: number, expected?: number): Promise<Outcome> => {
    const deal = await lockDeal(tx, actor, 'terms.accept', dealId);
    if (expected !== undefined) assertVersion(expected, deal.version);
    const row = await store.get(dealId, version, tx);
    if (deal.status !== 'TERMS_PENDING_LANDLORD' && deal.status !== 'AWAITING_PAYMENT') throw moved(deal);
    assertPending(deal, row);
    const next = await store.mark(tx, actor, row, 'declined', 'declined');
    if (deal.status === 'TERMS_PENDING_LANDLORD') await ctx.transitionDeal(tx, { dealId, event: 'landlord_declined', actor, context: { termsVersion: version } });
    await store.changed(tx, dealId, version, deal.status === 'AWAITING_PAYMENT' ? 'proposal_declined' : 'landlord_declined');
    return done(tx, next);
  };

  // ── The renter ──────────────────────────────────────────────
  const agree = async (tx: Tx, actor: User, dealId: Uuid, version: number, expected?: number): Promise<Outcome> => {
    const deal = await lockDeal(tx, actor, 'terms.agree_and_pay', dealId);
    if (expected !== undefined) assertVersion(expected, deal.version);
    const row = await store.get(dealId, version, tx);
    if (deal.status !== 'AWAITING_PAYMENT') throw moved(deal);
    assertCurrent(deal, row);
    if (row.status === 'agreed') return done(tx, row);
    assertNotReported(deal, await listings.getForDeal(deal.listingId, tx));
    await assertCanStillPay(deal, tx);
    assertAgreementReady(deal, row);
    const next = await store.mark(tx, actor, row, 'agreed', 'agreed', { renterAgreedAt: ctx.clock.now() });
    await deals.patch(dealId, { agreedTermsVersion: version }, tx);
    await deals.systemMessage(dealId, 'system', { event: 'terms_agreed', version }, tx);
    return done(tx, next);
  };

  /** T9: back to the version before, as it was. Nothing is created. */
  const decline = async (tx: Tx, actor: User, dealId: Uuid, version: number, expected?: number): Promise<Outcome> => {
    const deal = await lockDeal(tx, actor, 'terms.agree_and_pay', dealId);
    if (expected !== undefined) assertVersion(expected, deal.version);
    const row = await store.get(dealId, version, tx);
    if (deal.status !== 'AWAITING_PAYMENT') throw moved(deal);
    assertCurrent(deal, row);
    if (row.status !== 'approved') throw moved(deal, { terms: row.status });
    const back = deal.agreedTermsVersion === null ? await store.approvedBefore(dealId, version, tx) : await store.get(dealId, deal.agreedTermsVersion, tx);
    if (!back) throw moved(deal, { terms: 'nothing_to_return_to' }); // G-100
    await store.mark(tx, actor, row, 'declined', 'declined');
    await ctx.transitionDeal(tx, { dealId, event: 'renter_declined_version', actor, context: { termsVersion: version } });
    const restored = await store.mark(tx, actor, back, back.renterAgreedAt ? 'agreed' : 'approved', 'restored');
    await deals.patch(dealId, { currentTermsVersion: back.version, moveInOn: back.tenancyStart }, tx);
    await store.changed(tx, dealId, back.version, 'renter_declined');
    return done(tx, restored);
  };

  /** G-11: waits for the landlord and changes nothing until then. A new proposal replaces the one before it. */
  const propose = async (tx: Tx, actor: User, dealId: Uuid, wanted: Pick<Wanted, 'annualRent' | 'moveInOn'>, expected?: number): Promise<Outcome> => {
    const deal = await lockDeal(tx, actor, 'terms.agree_and_pay', dealId);
    if (expected !== undefined) assertVersion(expected, deal.version);
    if (deal.status !== 'AWAITING_PAYMENT') throw moved(deal);
    const listing = await listings.getForDeal(deal.listingId, tx);
    assertNotReported(deal, listing);
    await assertCanStillPay(deal, tx);
    const price = await newPrice(await store.get(dealId, deal.currentTermsVersion!, tx), listing!, wanted);
    await store.supersede(tx, actor, [await store.pending(dealId, tx)]);
    const row = await store.write(tx, actor, deal, 'renter', price).catch((e: unknown) => { throw reported(e, dealId); });
    await deals.systemMessage(dealId, 'system', { event: 'terms_proposed', version: row.version }, tx);
    return done(tx, row);
  };

  // ── Reading ─────────────────────────────────────────────────
  const read = async (actor: User, dealId: Uuid, version: number, accountStatus: string): Promise<{ deal: DealView; terms: TermsView }> => {
    const deal = await deals.get(dealId);
    if (!deal) throw fail('NOT_FOUND');
    await store.authorize(actor, 'deal.view', deal, { accountStatus, open: !TERMINAL.has(deal.status) });
    return { deal, terms: toView(await store.get(dealId, version)) };
  };

  const OPEN_TO_PROPOSALS: readonly DealStatus[] = ['AWAITING_PAYMENT', 'PAYMENT_PROCESSING'];
  const port: TermsPort = {
    buildForDeal,
    async get(dealId, version, tx) { const row = await store.find(dealId, version, tx); return row && toView(row); },
    async agreed(dealId, tx) {
      const deal = await deals.get(dealId, tx);
      // Newer terms the renter hasn't agreed to stop the old ones from being paid.
      if (!deal || deal.agreedTermsVersion === null || deal.agreedTermsVersion !== deal.currentTermsVersion) return null;
      const row = await store.find(dealId, deal.agreedTermsVersion, tx);
      return row?.status === 'agreed' ? toView(row) : null;
    },
    async proposal(dealId, tx) {
      const deal = await deals.get(dealId, tx);
      const row = deal && OPEN_TO_PROPOSALS.includes(deal.status) ? await store.pending(dealId, tx) : null;
      return row && toView(row);
    },
  };
  return { approve, change, reject, agree, decline, propose, read, port };
};
export type Terms = ReturnType<typeof createTerms>;

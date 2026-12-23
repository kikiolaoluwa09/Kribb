import type { Actor, CaseDecisionView, Kobo, ListingForDeal, Ports, Tx, Uuid } from '../../contracts/index.js';
import type { Config } from '../../platform/config/index.js';
import { fail, invalidField } from '../../platform/errors/index.js';
import { applyBps, toWire } from '../../platform/money/index.js';
import type { SystemWindows } from '../../platform/system-windows.js';
import { lagosDate, lagosDayAt } from '../../platform/time/index.js';
import { canRelease, decisionStands } from './can-release.js';
import type { GuardName } from './transitions.js';

/** What the caller knows about this event. Anything that decides money is looked up again, not taken from here. */
export interface TransitionContext {
  /** T1 */
  listingId?: Uuid;
  /** T1 from a lead: the renter being written to. */
  renterId?: Uuid;
  /** T2 */
  offerRent?: Kobo;
  /** T5 */
  bidId?: Uuid;
  /** T10: the version on the renter's screen. */
  termsVersion?: number;
  /** T12: what the partner reported. */
  payment?: { amount: Kobo; payerNameMatch: boolean | null };
  /** T20, T21, T22, T32, T33 */
  decisionId?: Uuid;
  /** T31 */
  approvalId?: Uuid;
  reason?: string;
}
export interface DealFacts {
  id: Uuid; listingId: Uuid; renterId: Uuid; landlordId: Uuid; agentId: Uuid | null;
  currentTermsVersion: number | null; agreedTermsVersion: number | null; payBy: Date | null; moveInOn: string | null;
  renterConfirmedAt: Date | null; landlordConfirmedAt: Date | null; heldForReportAt: Date | null;
}
export interface GuardInput {
  tx: Tx; deal: DealFacts; actor: Actor; context: TransitionContext; now: Date;
  ports: Ports; config: Config; windows: Pick<SystemWindows, 'effectiveDeadline'>;
  /** Asks the state machine's own table. */
  otherHeldDeal(): Promise<boolean>;
}
type Guard = (g: GuardInput) => Promise<void>;

const payByPassed = async (g: GuardInput) => g.deal.payBy !== null && g.now >= (await g.windows.effectiveDeadline(g.deal.payBy, { tx: g.tx }));
const listingFor = async (g: GuardInput) => {
  const listing = await g.ports.listings.getForDeal(g.deal.listingId, g.tx);
  if (!listing) throw fail('NOT_FOUND');
  return listing;
};
const decisionFor = async (g: GuardInput): Promise<CaseDecisionView> => {
  const decision = g.context.decisionId ? await g.ports.cases.getDecision(g.context.decisionId, g.tx) : null;
  if (!decision) throw fail('CASE_OPEN', { decision: 'missing' });
  return decision;
};
export const isMoveInDateReached = (moveInOn: string | null, now: Date): boolean => moveInOn !== null && lagosDate(now) >= moveInOn;

/** E16, R23: the floor is on the listed rent and is the same for both sides. The private minimum plays no part (E17). */
export const assertRentAllowed = async (g: Pick<GuardInput, 'config' | 'now'>, listing: Pick<ListingForDeal, 'annualRent' | 'openToOffers'>, rent: Kobo): Promise<void> => {
  if (!listing.openToOffers) { // G-12
    if (rent !== listing.annualRent) throw invalidField('annual_rent', 'must_equal_listed_rent');
    return;
  }
  const floor = applyBps(listing.annualRent, await g.config.getConfig('deal.offer_floor_bps', g.now));
  if (rent < floor) throw fail('OFFER_BELOW_FLOOR', { min_amount: toWire(floor) });
};

export const GUARDS: Record<GuardName, Guard> = {
  async listing_visible(g) {
    if (!(await g.ports.listings.isVisibleTo(g.actor, g.deal.listingId, g.now))) throw fail('NOT_FOUND');
  },
  async offer_allowed(g) {
    if (g.context.offerRent === undefined) throw invalidField('annual_rent', 'required');
    await assertRentAllowed(g, await listingFor(g), g.context.offerRent);
  },
  async inspection_completed(g) {
    if (!(await g.ports.inspections.hasCompletedOnDeal(g.deal.id, g.tx))) throw invalidField('inspection', 'not_completed');
  },
  async bid_acceptable(g) {
    const bid = g.context.bidId ? await g.ports.deals.getBid(g.context.bidId, g.tx) : null;
    if (!bid || bid.dealId !== g.deal.id || bid.status !== 'active') throw fail('BID_NOT_ACTIVE');
    if (g.now >= (await g.windows.effectiveDeadline(bid.expiresAt, { tx: g.tx }))) throw fail('OFFER_EXPIRED');
    const from = g.actor.type === 'user' && g.actor.role === 'renter' ? 'landlord_side' : 'renter';
    if (bid.side !== from) throw fail('ROLE_NOT_ALLOWED'); // nobody accepts their own side's bid
  },
  async payout_account_ready(g) {
    if (!(await g.ports.payoutAccounts.hasActive(g.deal.landlordId, g.tx))) throw fail('PAYOUT_ACCOUNT_REQUIRED');
  },
  async listing_free(g) {
    await g.ports.listings.lock(g.deal.listingId, g.tx); // two approvals on one listing go one after the other
    if (await g.otherHeldDeal()) throw fail('LISTING_HELD');
  },
  async not_reported(g) { // E21, G-44
    if (g.deal.heldForReportAt) throw fail('STATE_CHANGED', { held_for_report: true });
  },
  async can_still_pay(g) {
    if (await payByPassed(g)) throw fail('OFFER_EXPIRED');
  },
  async terms_agreed(g) {
    const { currentTermsVersion: current, agreedTermsVersion: agreed } = g.deal;
    const shown = g.context.termsVersion ?? current;
    if (current === null || agreed !== current || shown !== current) throw fail('TERMS_CHANGED', { current_version: current });
    if ((await g.ports.terms.agreed(g.deal.id, g.tx))?.version !== current) throw fail('TERMS_CHANGED', { current_version: current });
  },
  async inspection_before_payment(g) { // G-37
    if (!(await g.config.getConfig('deal.require_confirmed_inspection_before_payment', g.now))) return;
    if (!(await g.ports.inspections.hasConfirmedOnDeal(g.deal.id, g.tx))) throw invalidField('inspection', 'required');
  },
  async pay_by_passed(g) {
    if (!(await payByPassed(g))) throw fail('STATE_CHANGED', { pay_by: 'not_passed' });
  },
  async before_pay_by(g) {
    if (await payByPassed(g)) throw fail('STATE_CHANGED', { pay_by: 'passed' });
  },
  async amount_and_name_match(g) {
    const terms = await g.ports.terms.agreed(g.deal.id, g.tx);
    const paid = g.context.payment;
    if (!terms || !paid || paid.amount !== terms.renterTotal) throw invalidField('amount', 'must_equal_total');
    if (paid.payerNameMatch !== true) throw fail('NAME_MISMATCH');
  },
  async move_in_date_reached(g) {
    if (!isMoveInDateReached(g.deal.moveInOn, g.now)) throw fail('MOVE_IN_NOT_DUE');
  },
  async before_move_in_date(g) {
    if (isMoveInDateReached(g.deal.moveInOn, g.now)) throw fail('STATE_CHANGED', { move_in: 'reached' });
  },
  async can_release(g) {
    const answer = canRelease({
      dealId: g.deal.id, renterConfirmedAt: g.deal.renterConfirmedAt, landlordConfirmedAt: g.deal.landlordConfirmedAt,
      caseBlocks: await g.ports.cases.blocksRelease(g.deal.id, g.tx),
      // Staff always go through a decision; a renter or landlord never can.
      decision: g.actor.type === 'staff' ? await decisionFor(g) : null,
      held: await g.ports.payments.heldForDeal(g.deal.id, g.tx),
      makerCheckerAbove: await g.config.getConfig('money.maker_checker_threshold_kobo', g.now),
      secondCheckWithoutBothConfirmations: await g.config.getConfig('release.case_decision_second_check_without_both_confirmations', g.now),
    });
    if (!answer.ok) throw fail(answer.code, answer.details);
  },
  async refund_decided(g) {
    const decision = await decisionFor(g);
    if (decision.dealId !== g.deal.id || decision.outcome !== 'refund') throw fail('CASE_OPEN', { decision: 'not_a_refund' });
    const needsSecond = (await g.ports.payments.heldForDeal(g.deal.id, g.tx)) > (await g.config.getConfig('money.maker_checker_threshold_kobo', g.now));
    if (!decisionStands(decision, needsSecond)) throw fail('CASE_OPEN', { decision: 'needs_second_approval' });
  },
  async move_in_overdue(g) { // G-32: day 4 at 09:00
    if (!g.deal.moveInOn || g.now < lagosDayAt(g.deal.moveInOn, 4, '09:00')) throw fail('MOVE_IN_NOT_DUE');
    if (g.deal.renterConfirmedAt && g.deal.landlordConfirmedAt) throw fail('STATE_CHANGED', { move_in: 'confirmed' });
  },
  async exception_approved(g) {
    const a = g.context.approvalId ? await g.ports.approvals.get(g.context.approvalId, g.tx) : null;
    const forThis = a?.kind === 'exception_resolution' && (a.payload as { deal_id?: unknown } | null)?.deal_id === g.deal.id;
    if (!a || !forThis || a.status !== 'approved' || !a.checkerId || a.checkerId === a.makerId) throw fail('ROLE_NOT_ALLOWED', { approval: 'required' });
  },
};

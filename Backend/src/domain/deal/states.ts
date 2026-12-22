import type { DealStatus, Role } from '../../contracts/index.js';
import { displayLagosDay } from '../../platform/time/index.js';

export const TERMINAL: ReadonlySet<DealStatus> = new Set<DealStatus>(['CLOSED_PASSED', 'CLOSED_BEFORE_PAYMENT', 'PAYMENT_EXPIRED', 'SETTLED', 'REFUNDED', 'PARTIALLY_REFUNDED']);
/** The one_held_deal index: only one deal per listing may be in these. */
export const HELD: readonly DealStatus[] = [
  'AWAITING_PAYMENT', 'PAYMENT_PROCESSING', 'FUNDED', 'CANCELLATION_REQUESTED', 'DISPUTED', 'AWAITING_MOVE_IN_CONFIRMATION',
  'RELEASE_APPROVED', 'SETTLEMENT_PROCESSING', 'PAYOUT_FAILED', 'SETTLEMENT_EXCEPTION',
];
/** States in which the partner holds this deal's money (T28). */
export const HOLDING_MONEY: readonly DealStatus[] = [
  'FUNDED', 'CANCELLATION_REQUESTED', 'DISPUTED', 'AWAITING_MOVE_IN_CONFIRMATION', 'RELEASE_APPROVED', 'SETTLEMENT_PROCESSING', 'PAYOUT_FAILED', 'REFUND_PENDING',
];

export type Stage = 'inspect' | 'negotiate' | 'review_and_pay' | 'paid_to_partner' | 'move_in';
/** null once a deal closed without anyone paying. */
export const stageFor = (status: DealStatus): Stage | null => {
  switch (status) {
    case 'INQUIRY': return 'inspect';
    case 'NEGOTIATING': return 'negotiate';
    case 'TERMS_PENDING_LANDLORD': case 'AWAITING_PAYMENT': case 'PAYMENT_PROCESSING': return 'review_and_pay';
    case 'FUNDED': case 'DISPUTED': case 'CANCELLATION_REQUESTED': return 'paid_to_partner';
    case 'CLOSED_PASSED': case 'CLOSED_BEFORE_PAYMENT': case 'PAYMENT_EXPIRED': return null;
    default: return 'move_in';
  }
};

export type NextAction =
  | 'book_inspection' | 'reply' | 'make_offer' | 'review_offer' | 'approve_terms' | 'agree_and_pay' | 'confirm_move_in'
  | 'respond_to_cancellation' | 'respond_to_case' | 'fix_payout_account' | 'leave_review' | null;
export interface StatusView { status_label: string; headline: string; next_action: NextAction }
type Words = readonly [label: string, headline: string, next: NextAction];
interface PerRole { renter: Words; landlord: Words; agent?: Words }

/**
 * One table for all three app modes, so everyone is told the same story (XR-01). {move_in} becomes "1 Jan".
 * Without its own entry the agent sees the landlord's words with no next action.
 */
const TABLE: Record<DealStatus, PerRole> = {
  INQUIRY: { renter: ['Asking', 'See the home before you decide', 'book_inspection'], landlord: ['New enquiry', 'A renter is interested', 'reply'], agent: ['New enquiry', 'A renter is interested', 'reply'] },
  NEGOTIATING: { renter: ['Negotiating', 'Agree the rent and move-in date', 'make_offer'], landlord: ['Negotiating', 'Agree the rent and move-in date', 'review_offer'], agent: ['Negotiating', 'Agree the rent and move-in date', 'review_offer'] },
  TERMS_PENDING_LANDLORD: { renter: ['Waiting for landlord', 'The landlord is checking the final terms', null], landlord: ['Approve terms', 'Check and approve the final terms', 'approve_terms'], agent: ['Waiting for landlord', 'Only the landlord can approve the final terms', null] },
  AWAITING_PAYMENT: { renter: ['Pay to secure', 'Check the terms and pay to secure the home', 'agree_and_pay'], landlord: ['Waiting for payment', 'The renter has been asked to pay', null] },
  PAYMENT_PROCESSING: { renter: ['Payment processing', 'We’re confirming your payment', null], landlord: ['Payment processing', 'The renter’s payment is being confirmed', null] },
  PAYMENT_EXPIRED: { renter: ['Time ran out', 'The time to pay has passed', null], landlord: ['Payment not made', 'The renter didn’t pay in time', null] },
  FUNDED: { renter: ['Paid, move in by {move_in}', 'Your money is held until you both confirm move-in', null], landlord: ['Paid, waiting for move-in', 'The money is held until you both confirm move-in', null] },
  CANCELLATION_REQUESTED: { renter: ['Cancellation requested', 'A cancellation is being looked at', null], landlord: ['Cancellation requested', 'A cancellation is being looked at', 'respond_to_cancellation'] },
  DISPUTED: { renter: ['Case open', 'The money stays held while we look into this', 'respond_to_case'], landlord: ['Case open', 'The money stays held while we look into this', 'respond_to_case'], agent: ['Case open', 'The money stays held while we look into this', 'respond_to_case'] },
  AWAITING_MOVE_IN_CONFIRMATION: { renter: ['Confirm move-in', 'Confirm once you have the keys and the home is right', 'confirm_move_in'], landlord: ['Confirm move-in', 'Confirm once the renter has the keys', 'confirm_move_in'], agent: ['Waiting for move-in', 'The renter and landlord both need to confirm', null] },
  RELEASE_APPROVED: { renter: ['Move-in confirmed', 'The payment is being released', null], landlord: ['Release approved', 'Your payout is being prepared', null] },
  SETTLEMENT_PROCESSING: { renter: ['Move-in confirmed', 'The payment is being released', null], landlord: ['Payout on its way', 'Your payout is on its way to your bank', null] },
  PAYOUT_FAILED: { renter: ['Move-in confirmed', 'The payment is being released', null], landlord: ['Payout needs attention', 'A payout didn’t go through. The money is safe', 'fix_payout_account'], agent: ['Payout needs attention', 'A payout didn’t go through. The money is safe', 'fix_payout_account'] },
  SETTLEMENT_EXCEPTION: { renter: ['Under review', 'We’re checking this payment. The money is safe', null], landlord: ['Under review', 'We’re checking this payment. The money is safe', null] },
  SETTLED: { renter: ['Completed', 'You’ve moved in', 'leave_review'], landlord: ['Completed', 'You’ve been paid', 'leave_review'] },
  REFUND_PENDING: { renter: ['Refund on its way', 'Your refund is on its way', null], landlord: ['Refund in progress', 'The renter is being refunded', null] },
  REFUNDED: { renter: ['Refunded', 'Your money has been returned', null], landlord: ['Refunded', 'The renter has been refunded', null] },
  PARTIALLY_REFUNDED: { renter: ['Partly refunded', 'Part of your money has been returned', null], landlord: ['Partly refunded', 'The renter has been partly refunded', null] },
  CLOSED_PASSED: { renter: ['Closed', 'You passed on this home', null], landlord: ['Closed', 'The renter passed on this home', null] },
  CLOSED_BEFORE_PAYMENT: { renter: ['No longer available', 'This home is no longer available', null], landlord: ['Closed', 'This deal closed before payment', null] },
};

export const statusView = (status: DealStatus, viewer: Role, facts: { moveInOn: string | null }): StatusView => {
  const row = TABLE[status];
  const [label, headline, next] = viewer === 'agent' ? (row.agent ?? ([row.landlord[0], row.landlord[1], null] as const)) : row[viewer];
  const fill = (s: string) => (facts.moveInOn ? s.replace('{move_in}', displayLagosDay(facts.moveInOn)) : s.replace(', move in by {move_in}', ''));
  return { status_label: fill(label), headline: fill(headline), next_action: next };
};

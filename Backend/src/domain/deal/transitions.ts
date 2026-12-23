import type { DealStatus, Role, StaffRole } from '../../contracts/index.js';
import { HOLDING_MONEY } from './states.js';

export const DEAL_EVENTS = [
  'question_asked', 'inspection_requested', 'offer_made', 'lead_contacted', 'proceed', 'pass', 'withdraw', 'bid_accepted', 'landlord_approved', 'landlord_declined',
  'landlord_changed', 'terms_changed', 'renter_declined_version', 'payment_started', 'pay_by_passed', 'payment_confirmed', 'payment_failed',
  'payment_returned', 'payment_unpaid', 'move_in_date_reached', 'case_raised', 'cancellation_requested', 'second_confirmation', 'move_in_overdue',
  'cancellation_agreed', 'case_decided_refund', 'case_decided_release', 'transfers_instructed', 'all_payouts_paid', 'payout_failed',
  'refund_completed', 'ledger_mismatch', 'cancellation_not_upheld', 'listing_closed', 'exception_resolved',
] as const;
export type DealEvent = (typeof DEAL_EVENTS)[number];
export const OPENING_EVENTS: ReadonlySet<DealEvent> = new Set<DealEvent>(['question_asked', 'inspection_requested', 'offer_made', 'lead_contacted']);

export type GuardName =
  | 'listing_visible' | 'offer_allowed' | 'inspection_completed' | 'bid_acceptable' | 'payout_account_ready' | 'listing_free' | 'not_reported'
  | 'terms_agreed' | 'inspection_before_payment' | 'can_still_pay' | 'pay_by_passed' | 'before_pay_by' | 'amount_and_name_match' | 'move_in_date_reached'
  | 'before_move_in_date' | 'can_release' | 'refund_decided' | 'move_in_overdue' | 'exception_approved';

export type By = Role | 'system' | 'partner' | StaffRole;
export interface Transition {
  id: `T${number}`;
  from: readonly DealStatus[] | 'none';
  events: readonly DealEvent[];
  /** `by_date`: FUNDED before the move-in date, otherwise AWAITING_MOVE_IN_CONFIRMATION. `before_exception`: where it was. */
  to: DealStatus | 'by_date' | 'before_exception';
  by: readonly By[];
  guards?: readonly GuardName[];
}

const deciders = ['case_reviewer', 'case_lead'] as const;

/** 6.4, with the added rows T29 to T33. The first row whose from, event and time guard fit is used. */
export const TRANSITIONS: readonly Transition[] = [
  { id: 'T1', from: 'none', events: ['question_asked', 'inspection_requested', 'offer_made'], to: 'INQUIRY', by: ['renter'], guards: ['listing_visible'] },
  /** T1 for DealPort.openFromLead: the appointed agent writes first to a renter who agreed to be contacted (08). */
  { id: 'T1', from: 'none', events: ['lead_contacted'], to: 'INQUIRY', by: ['agent'], guards: ['listing_visible'] },
  { id: 'T2', from: ['INQUIRY'], events: ['offer_made'], to: 'NEGOTIATING', by: ['renter'], guards: ['offer_allowed'] },
  { id: 'T3', from: ['INQUIRY'], events: ['proceed'], to: 'NEGOTIATING', by: ['renter'], guards: ['inspection_completed'] },
  { id: 'T4', from: ['INQUIRY', 'NEGOTIATING'], events: ['pass', 'withdraw'], to: 'CLOSED_PASSED', by: ['renter'] },
  { id: 'T5', from: ['NEGOTIATING'], events: ['bid_accepted'], to: 'TERMS_PENDING_LANDLORD', by: ['renter', 'landlord'], guards: ['bid_acceptable'] },
  { id: 'T6', from: ['TERMS_PENDING_LANDLORD'], events: ['landlord_approved'], to: 'AWAITING_PAYMENT', by: ['landlord'], guards: ['not_reported', 'payout_account_ready', 'listing_free'] },
  { id: 'T7', from: ['TERMS_PENDING_LANDLORD'], events: ['landlord_declined', 'landlord_changed'], to: 'NEGOTIATING', by: ['landlord'] },
  { id: 'T8', from: ['AWAITING_PAYMENT'], events: ['terms_changed'], to: 'AWAITING_PAYMENT', by: ['landlord'] },
  { id: 'T9', from: ['AWAITING_PAYMENT'], events: ['renter_declined_version'], to: 'AWAITING_PAYMENT', by: ['renter'] },
  { id: 'T10', from: ['AWAITING_PAYMENT'], events: ['payment_started'], to: 'PAYMENT_PROCESSING', by: ['renter'], guards: ['not_reported', 'can_still_pay', 'terms_agreed', 'inspection_before_payment'] },
  { id: 'T11', from: ['AWAITING_PAYMENT'], events: ['pay_by_passed'], to: 'PAYMENT_EXPIRED', by: ['system'], guards: ['pay_by_passed'] },
  { id: 'T12', from: ['PAYMENT_PROCESSING'], events: ['payment_confirmed'], to: 'FUNDED', by: ['partner'], guards: ['amount_and_name_match'] },
  { id: 'T13', from: ['PAYMENT_PROCESSING'], events: ['payment_failed', 'payment_returned'], to: 'AWAITING_PAYMENT', by: ['partner'], guards: ['before_pay_by'] },
  { id: 'T14', from: ['PAYMENT_PROCESSING'], events: ['payment_failed', 'payment_returned', 'payment_unpaid'], to: 'PAYMENT_EXPIRED', by: ['partner', 'system'], guards: ['pay_by_passed'] },
  { id: 'T15', from: ['FUNDED'], events: ['move_in_date_reached'], to: 'AWAITING_MOVE_IN_CONFIRMATION', by: ['system'], guards: ['move_in_date_reached'] },
  { id: 'T16', from: ['FUNDED', 'AWAITING_MOVE_IN_CONFIRMATION'], events: ['case_raised'], to: 'DISPUTED', by: ['renter', 'landlord', 'agent'] },
  { id: 'T17', from: ['FUNDED'], events: ['cancellation_requested'], to: 'CANCELLATION_REQUESTED', by: ['renter', 'landlord'], guards: ['before_move_in_date'] },
  { id: 'T18', from: ['AWAITING_MOVE_IN_CONFIRMATION'], events: ['second_confirmation'], to: 'RELEASE_APPROVED', by: ['renter', 'landlord'], guards: ['can_release'] },
  { id: 'T19', from: ['AWAITING_MOVE_IN_CONFIRMATION'], events: ['move_in_overdue'], to: 'AWAITING_MOVE_IN_CONFIRMATION', by: ['system'], guards: ['move_in_overdue'] },
  // G-04: a landlord who asks to cancel is backing out; a renter who asks needs the landlord. Either way the landlord agrees.
  { id: 'T20', from: ['CANCELLATION_REQUESTED'], events: ['cancellation_agreed'], to: 'REFUND_PENDING', by: ['landlord'] },
  { id: 'T20', from: ['CANCELLATION_REQUESTED'], events: ['case_decided_refund'], to: 'REFUND_PENDING', by: deciders, guards: ['refund_decided'] },
  { id: 'T21', from: ['DISPUTED'], events: ['case_decided_release'], to: 'RELEASE_APPROVED', by: deciders, guards: ['can_release'] },
  { id: 'T22', from: ['DISPUTED'], events: ['case_decided_refund'], to: 'REFUND_PENDING', by: deciders, guards: ['refund_decided'] },
  { id: 'T23', from: ['RELEASE_APPROVED'], events: ['transfers_instructed'], to: 'SETTLEMENT_PROCESSING', by: ['system'] },
  { id: 'T24', from: ['SETTLEMENT_PROCESSING'], events: ['all_payouts_paid'], to: 'SETTLED', by: ['partner'] },
  { id: 'T25', from: ['SETTLEMENT_PROCESSING'], events: ['payout_failed'], to: 'PAYOUT_FAILED', by: ['partner'] },
  { id: 'T26', from: ['PAYOUT_FAILED'], events: ['all_payouts_paid'], to: 'SETTLED', by: ['partner'] },
  { id: 'T27', from: ['REFUND_PENDING'], events: ['refund_completed'], to: 'REFUNDED', by: ['partner'] },
  { id: 'T28', from: HOLDING_MONEY, events: ['ledger_mismatch'], to: 'SETTLEMENT_EXCEPTION', by: ['system'] },
  { id: 'T29', from: ['CANCELLATION_REQUESTED'], events: ['cancellation_not_upheld'], to: 'by_date', by: deciders },
  { id: 'T30', from: ['INQUIRY', 'NEGOTIATING', 'TERMS_PENDING_LANDLORD'], events: ['listing_closed'], to: 'CLOSED_BEFORE_PAYMENT', by: ['system'] },
  { id: 'T31', from: ['SETTLEMENT_EXCEPTION'], events: ['exception_resolved'], to: 'before_exception', by: ['finance_ops'], guards: ['exception_approved'] },
  { id: 'T32', from: ['AWAITING_MOVE_IN_CONFIRMATION'], events: ['case_decided_release'], to: 'RELEASE_APPROVED', by: deciders, guards: ['can_release'] },
  { id: 'T33', from: ['AWAITING_MOVE_IN_CONFIRMATION'], events: ['case_decided_refund'], to: 'REFUND_PENDING', by: deciders, guards: ['refund_decided'] },
];

export const transitionsFor = (from: DealStatus | null, event: DealEvent): Transition[] =>
  TRANSITIONS.filter((t) => t.events.includes(event) && (from === null ? t.from === 'none' : t.from !== 'none' && t.from.includes(from)));

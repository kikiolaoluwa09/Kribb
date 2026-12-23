import { z } from 'zod';
import { DEAL_STATUSES, type Role, type Uuid } from './index.js';

/**
 * Every domain event. Payloads are strict: no private minimum, phone number or exact address may be added
 * (test/unit/events.test.ts checks the field names). `client` lists the payload fields each role may receive over
 * realtime; an event without it never leaves the server.
 */
const id = z.uuid();
const amount = z.int().nonnegative();
const day = z.iso.date();
interface Definition<S extends z.ZodObject> { schema: S; client?: Partial<Record<Role, readonly (keyof z.output<S> & string)[]>> }
const define = <S extends z.ZodRawShape>(shape: S, client?: Definition<z.ZodObject<S, z.core.$strict>>['client']) =>
  ({ schema: z.strictObject(shape), ...(client ? { client } : {}) }) as Definition<z.ZodObject<S, z.core.$strict>>;
const everyone = <F extends string>(...fields: F[]) => ({ renter: fields, landlord: fields, agent: fields });
const status = z.enum(DEAL_STATUSES);
const bidFields = { deal_id: id, bid_id: id, number: z.int(), side: z.enum(['renter', 'landlord_side']) };
const visitFields = { deal_id: id, inspection_id: id, starts_at: z.iso.datetime() };
const VISIT = ['deal_id', 'inspection_id', 'starts_at'] as const;

export const EVENTS = {
  'deal.state_changed': define({ deal_id: id, reference: z.string(), event: z.string(), from: status.nullable(), to: status, version: z.int() }, everyone('deal_id', 'reference', 'from', 'to', 'version')),
  'deal.message.created': define({ deal_id: id, message_id: id, kind: z.enum(['text', 'system', 'bid', 'inspection', 'payment', 'case']), sender_id: id.nullable() }, everyone('deal_id', 'message_id', 'kind', 'sender_id')),
  'listing.published': define({ listing_id: id, version: z.int(), area_id: id.nullable(), early_access_until: z.iso.datetime().nullable() }),
  'listing.status_changed': define({ listing_id: id, from: z.string().nullable(), to: z.string(), reason: z.string().nullable() }, { landlord: ['listing_id', 'from', 'to', 'reason'], agent: ['listing_id', 'from', 'to'] }),
  'media.ready': define({ media_id: id, purpose: z.string(), status: z.enum(['ready', 'rejected']), reason: z.string().nullable() }, everyone('media_id', 'purpose', 'status', 'reason')),
  'terms.version_created': define({ deal_id: id, version: z.int(), proposed_by: z.enum(['system', 'landlord', 'renter']), renter_total: amount }, everyone('deal_id', 'version', 'proposed_by')),
  'release.approved': define({ deal_id: id, release_id: id, approved_by: z.enum(['joint_confirmation', 'case_decision']) }, everyone('deal_id')),
  'transfer.instructed': define({ deal_id: id, transfer_id: id, recipient_role: z.enum(['landlord', 'agent', 'kribb']), amount }),
  'refund.requested': define({ deal_id: id.nullable(), refund_id: id, payment_id: id, amount, reason: z.string() }, { renter: ['deal_id', 'refund_id', 'amount'] }),
  'refund.succeeded': define({ deal_id: id.nullable(), refund_id: id, payment_id: id, amount }, { renter: ['deal_id', 'refund_id', 'amount'] }),
  'renter_preferences.updated': define({ user_id: id, share_with_agents: z.boolean() }),
  'user.role_added': define({ user_id: id, role: z.enum(['renter', 'landlord', 'agent']) }),
  'user.badge_changed': define({ user_id: id, badge: z.string(), active: z.boolean() }, everyone('user_id', 'badge', 'active')),
  'mandate.ended': define({ mandate_id: id, listing_id: id, agent_id: id, landlord_id: id, ended_on: day, reason: z.string().nullable() }, { landlord: ['mandate_id', 'listing_id', 'agent_id', 'ended_on'], agent: ['mandate_id', 'listing_id', 'ended_on'] }),
  'entitlement.started': define({ entitlement_id: id, user_id: id.nullable(), agency_id: id.nullable(), plan: z.string(), ends_at: z.iso.datetime() }),
  'entitlement.ended': define({ entitlement_id: id, user_id: id.nullable(), agency_id: id.nullable(), plan: z.string() }),
  'review.created': define({ review_id: id, deal_id: id, author_id: id, subject_id: id, rating: z.int().min(1).max(5) }),
  'config.changed': define({ key: z.string(), effective_from: z.iso.datetime() }),
  'system.window_opened': define({ window_id: id, status: z.enum(['degraded', 'payments_paused', 'maintenance', 'read_only']), planned_until: z.iso.datetime().nullable() }),
  'system.window_closed': define({ window_id: id, status: z.enum(['degraded', 'payments_paused', 'maintenance', 'read_only']) }),
  // Added by prompt 00: starts the scan-and-clean job once the app says its upload finished.
  'upload.received': define({ media_id: id, purpose: z.string() }),
  // Added by prompt 01. The security.* events are named in it; notifications and the case module act on them.
  'security.new_device': define({ user_id: id, device_id: id, challenge_id: id, ip_country: z.string().nullable() }, everyone('user_id', 'device_id', 'challenge_id', 'ip_country')),
  'security.session_revoked': define({ user_id: id, session_id: id, reason: z.enum(['refresh_reused']) }, everyone('user_id', 'session_id', 'reason')),
  'security.number_changed': define({ user_id: id, number_change_id: id, payouts_frozen_until: z.iso.datetime() }, everyone('user_id', 'payouts_frozen_until')),
  /** Carries no reason: one of them would say that the new number already has an account. */
  'security.number_change_failed': define({ user_id: id, number_change_id: id }, everyone('user_id', 'number_change_id')),
  /** The case module opens a security case from this. */
  'security.case_needed': define({ user_id: id, reason: z.enum(['not_me', 'number_change_review', 'payout_account_stopped']), source_id: id }),
  'verification.updated': define({ check_id: id, subject_type: z.enum(['user', 'listing']), subject_id: id, kind: z.string(), status: z.enum(['pending', 'approved', 'failed', 'expired']), reason: z.string().nullable() }, everyone('check_id', 'subject_type', 'subject_id', 'kind', 'status', 'reason')),
  'verification.expiring': define({ check_id: id, user_id: id, kind: z.string(), expires_on: day }, everyone('check_id', 'kind', 'expires_on')),
  'verification.start_queued': define({ check_id: id }),
  'verification.ready_to_start': define({ check_id: id, user_id: id }, everyone('check_id')),
  'verification.callback_received': define({ ref: z.string() }),
  // Added by prompt 02. Named in it; none carries a rent, a note or anything typed by a person.
  'listing.approved': define({ listing_id: id, waiting_for_agent: z.boolean() }, { landlord: ['listing_id', 'waiting_for_agent'] }),
  'listing.changes_requested': define({ listing_id: id, reasons: z.array(z.string()) }, { landlord: ['listing_id', 'reasons'] }),
  'listing.availability_check': define({ listing_id: id, stage: z.enum(['nudged', 'stale', 'paused']) }, { landlord: ['listing_id', 'stage'], agent: ['listing_id', 'stage'] }),
  'listing.edited_by_agent': define({ listing_id: id, edit_id: id, agent_id: id, field: z.enum(['photos', 'description', 'features']) }, { landlord: ['listing_id', 'edit_id', 'agent_id', 'field'] }),
  /** Staff only. The reporter's words stay in the report. */
  'listing.reported': define({ listing_id: id, report_id: id, reason: z.string() }),
  /** One saved search, one or more homes. `mode` says whether it is an instant alert or the daily summary. */
  'saved_search.match': define({ search_id: id, user_id: id, mode: z.enum(['instant', 'daily']), listing_ids: z.array(id).min(1).max(50), total: z.int() }, { renter: ['search_id', 'mode', 'listing_ids', 'total'] }),
  /** Sent only to pass holders, while the home is still hidden from everyone else. */
  'early_access.new_home': define({ search_id: id, user_id: id, listing_id: id }, { renter: ['search_id', 'listing_id'] }),
  // Added by prompt 03. None carries a rent, a place or anything typed by a person: the app asks for those, and is told only what it may see.
  'mandate.applied': define({ listing_id: id, application_id: id, agent_id: id }, { landlord: ['listing_id', 'application_id', 'agent_id'] }),
  'mandate.shortlisted': define({ listing_id: id, application_id: id }, { agent: ['listing_id', 'application_id'] }),
  'mandate.offered': define({ listing_id: id, application_id: id, agent_id: id, expires_at: z.iso.datetime() }, { landlord: ['listing_id', 'application_id', 'agent_id', 'expires_at'], agent: ['listing_id', 'application_id', 'expires_at'] }),
  'mandate.answered': define({ listing_id: id, application_id: id, agent_id: id, answer: z.enum(['accepted', 'declined', 'withdrawn', 'lapsed']) }, { landlord: ['listing_id', 'application_id', 'agent_id', 'answer'], agent: ['listing_id', 'application_id', 'answer'] }),
  /** Someone else was appointed, or the landlord will let it themselves. It doesn't say which. */
  'mandate.not_chosen': define({ listing_id: id, application_id: id }, { agent: ['listing_id', 'application_id'] }),
  'mandate.started': define({ mandate_id: id, listing_id: id, agent_id: id, landlord_id: id, starts_on: day, ends_on: day }, { landlord: ['mandate_id', 'listing_id', 'agent_id', 'starts_on', 'ends_on'], agent: ['mandate_id', 'listing_id', 'starts_on', 'ends_on'] }),
  'mandate.extended': define({ mandate_id: id, listing_id: id, ends_on: day }, { landlord: ['mandate_id', 'listing_id', 'ends_on'], agent: ['mandate_id', 'listing_id', 'ends_on'] }),
  'mandate.expiring': define({ mandate_id: id, listing_id: id, ends_on: day }, { landlord: ['mandate_id', 'listing_id', 'ends_on'], agent: ['mandate_id', 'listing_id', 'ends_on'] }),
  'bid.created': define(bidFields, everyone('deal_id', 'bid_id', 'number', 'side')),
  'bid.accepted': define(bidFields, everyone('deal_id', 'bid_id', 'number', 'side')),
  'bid.withdrawn': define({ ...bidFields, restored_bid_id: id.nullable() }, everyone('deal_id', 'bid_id', 'number', 'side', 'restored_bid_id')),
  'bid.expired': define(bidFields, everyone('deal_id', 'bid_id', 'number', 'side')),
  /** To the side that hasn't answered. */
  'bid.expiring': define({ ...bidFields, expires_at: z.iso.datetime() }, everyone('deal_id', 'bid_id', 'number', 'side', 'expires_at')),
  'inspection.requested': define(visitFields, everyone(...VISIT)),
  'inspection.suggested': define(visitFields, everyone(...VISIT)),
  'inspection.confirmed': define(visitFields, everyone(...VISIT)),
  'inspection.declined': define(visitFields, everyone(...VISIT)),
  'inspection.rescheduled': define(visitFields, everyone(...VISIT)),
  'inspection.cancelled': define(visitFields, everyone(...VISIT)),
  'inspection.lapsed': define(visitFields, everyone(...VISIT)),
  'inspection.completed': define(visitFields, everyone(...VISIT)),
  'inspection.no_show': define({ ...visitFields, missed_by: z.enum(['renter', 'host']) }, everyone(...VISIT, 'missed_by')),
  /** To the renter and the person showing the home. Ask inspections.forViewer() for the place when sending. */
  'inspection.reminder': define({ ...visitFields, when: z.enum(['day_before', 'two_hours']) }, everyone(...VISIT, 'when')),
  // Added by prompt 04. The app asks for the amounts, and is shown only its own side of them.
  /** To the landlord, once the agreement they are approving exists. */
  'terms.pending_approval': define({ deal_id: id, version: z.int() }, { landlord: ['deal_id', 'version'] }),
  /** `version` is the one now in force, or the proposal that was turned down. */
  'terms.changed': define({ deal_id: id, version: z.int(), change: z.enum(['landlord_changed', 'landlord_declined', 'proposal_approved', 'proposal_declined', 'renter_declined']) }, everyone('deal_id', 'version', 'change')),
  'payment.due': define({ deal_id: id, version: z.int(), pay_by: z.iso.datetime() }, { renter: ['deal_id', 'version', 'pay_by'] }),
  // Added by prompt 05. Amounts go only to the person who paid or is paid them.
  'payment.confirmed': define({ payment_id: id, deal_id: id.nullable(), purpose: z.enum(['deal', 'pass', 'boost_pack', 'seat']), source_id: id, amount }, { renter: ['payment_id', 'deal_id', 'purpose', 'amount'], landlord: ['deal_id', 'purpose'], agent: ['deal_id', 'purpose'] }),
  'payment.failed': define({ payment_id: id, deal_id: id.nullable(), purpose: z.enum(['deal', 'pass', 'boost_pack', 'seat']), reason: z.string() }, everyone('payment_id', 'deal_id', 'purpose', 'reason')),
  /** An hour in, and the bank still hasn't said. */
  'payment.delayed': define({ payment_id: id, deal_id: id.nullable() }, everyone('payment_id', 'deal_id')),
  'move_in.due': define({ deal_id: id, move_in_on: day }, { renter: ['deal_id', 'move_in_on'], landlord: ['deal_id', 'move_in_on'] }),
  'move_in.late': define({ deal_id: id, day: z.int().min(1).max(3) }, { renter: ['deal_id', 'day'], landlord: ['deal_id', 'day'] }),
  'move_in.escalated': define({ deal_id: id, case_id: id }, { renter: ['deal_id', 'case_id'], landlord: ['deal_id', 'case_id'] }),
  /** One side has confirmed. It goes to the other. */
  'move_in.confirmed': define({ deal_id: id, by: z.enum(['renter', 'landlord']) }, { renter: ['deal_id', 'by'], landlord: ['deal_id', 'by'] }),
  'cancellation.requested': define({ deal_id: id, request_id: id, by: z.enum(['renter', 'landlord']) }, { renter: ['deal_id', 'request_id', 'by'], landlord: ['deal_id', 'request_id', 'by'] }),
  'cancellation.answered': define({ deal_id: id, request_id: id, answer: z.enum(['agreed', 'case_opened']) }, { renter: ['deal_id', 'request_id', 'answer'], landlord: ['deal_id', 'request_id', 'answer'] }),
  'payout.sent': define({ deal_id: id, payout_id: id, amount }, { landlord: ['deal_id', 'payout_id', 'amount'], agent: ['deal_id', 'payout_id', 'amount'] }),
  'payout.paid': define({ deal_id: id, payout_id: id, amount }, { landlord: ['deal_id', 'payout_id', 'amount'], agent: ['deal_id', 'payout_id', 'amount'] }),
  'payout.failed': define({ deal_id: id, payout_id: id, reason: z.string() }, { landlord: ['deal_id', 'payout_id', 'reason'], agent: ['deal_id', 'payout_id', 'reason'] }),
  'payout_account.added': define({ user_id: id, payout_destination_id: id, active_from: z.iso.datetime() }, { landlord: ['payout_destination_id', 'active_from'], agent: ['payout_destination_id', 'active_from'] }),
  'payout_account.activated': define({ user_id: id, payout_destination_id: id }, { landlord: ['payout_destination_id'], agent: ['payout_destination_id'] }),
  // Added by prompt 06. None says why: the app asks for the case, and is shown what this person may see.
  'case.opened': define({ case_id: id, deal_id: id.nullable(), kind: z.string() }, everyone('case_id', 'deal_id', 'kind')),
  /** To each person whose side of it is needed. */
  'case.reply_due': define({ case_id: id, deal_id: id, reply_by: z.iso.datetime() }, everyone('case_id', 'deal_id', 'reply_by')),
  'case.evidence_requested': define({ case_id: id, deal_id: id.nullable(), request_id: id, due_at: z.iso.datetime() }, everyone('case_id', 'deal_id', 'request_id', 'due_at')),
  /** Only once it is final. */
  'case.decided': define({ case_id: id, deal_id: id, stage: z.enum(['decision', 'review']), outcome: z.enum(['release', 'refund', 'not_upheld']) }, everyone('case_id', 'deal_id', 'stage', 'outcome')),
  /** Staff only. */
  'case.decide_by_near': define({ case_id: id, assignee_id: id.nullable(), decide_by: z.iso.datetime() }),
  // Internal.
  'partner.event_received': define({ event_row_id: id }),
  /** Work for the money queue. Each step looks at what has been done before it does anything. */
  'money.step_due': define({ step: z.enum(['transfers', 'payout', 'refund', 'recovery', 'resume']), id }),
  'listing.geocode_requested': define({ listing_id: id }),
  /** A video that was too long, or deleted before anyone saw it. */
  'video.discarded': define({ media_id: id }),
  'listing.early_access_ended': define({ listing_id: id }),
  'staff.password_reset_requested': define({ staff_id: id }),
} as const;

export type EventType = keyof typeof EVENTS;
export const EVENT_TYPES = Object.keys(EVENTS) as EventType[];
export type EventPayload<T extends EventType> = z.output<(typeof EVENTS)[T]['schema']>;

export interface NewEvent<T extends EventType = EventType> {
  type: T; aggregate: string; aggregateId: Uuid; dealId?: Uuid | null;
  /** App users who may receive this over realtime. Each one's access is checked again at delivery. */
  audience?: Uuid[]; payload: EventPayload<T>;
}
export interface DomainEvent<T extends EventType = EventType> {
  id: string; type: T; aggregate: string; aggregateId: Uuid; dealId: Uuid | null; audience: Uuid[]; payload: EventPayload<T>; occurredAt: string;
}

/** What a viewer may see of an event, or null for nothing. */
export const eventForViewer = (event: DomainEvent, role: Role): Record<string, unknown> | null => {
  const fields = (EVENTS[event.type] as Definition<z.ZodObject> | undefined)?.client?.[role];
  if (!fields) return null;
  const payload = event.payload as Record<string, unknown>;
  return Object.fromEntries(fields.map((f) => [f, payload[f] ?? null]));
};

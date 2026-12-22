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

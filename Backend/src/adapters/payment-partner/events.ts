import { z } from 'zod';

/** The partner event names and shapes business code sees. Each adapter translates its provider's own into these. */
const ref = z.string();
const collection = z.object({ ref, reference: z.string().nullable().optional(), amount_received: z.int().nullable(), payer_name: z.string().nullable(), payer_name_match: z.boolean().nullable(), failure_reason: z.string().optional() });
/** A bank reversing a card payment. `ref` is the collection's. */
const dispute = z.object({ ref, amount: z.int().nullable() });
const outcome = z.object({ ref, amount: z.int().nullable(), failure_reason: z.string().optional() });
export const PARTNER_EVENTS = {
  'collection.processing': collection, 'collection.confirmed': collection, 'collection.failed': collection, 'collection.returned': collection,
  'payout.paid': outcome, 'payout.failed': outcome, 'payout.returned': outcome,
  'refund.succeeded': outcome, 'refund.failed': outcome, 'dispute.created': dispute,
  /** Something this version doesn't know. It is kept and ignored. */
  'partner.other': z.object({}),
} as const;
export type PartnerEventType = keyof typeof PARTNER_EVENTS;

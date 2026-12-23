import { and, eq, gte, isNull, sql } from 'drizzle-orm';
import type { ParsedEvent } from '../../contracts/adapters.js';
import type { Actor, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { PARTNER_EVENTS, type PartnerEventType } from '../../adapters/payment-partner/events.js';
import { q, schema } from '../../platform/db/index.js';
import { fail } from '../../platform/errors/index.js';
import type { Collections } from './collections.js';
import type { Payouts } from './payouts.js';
import type { Refunds } from './refunds.js';
import type { Partner } from './store.js';

const { partnerEvents: e, partnerEventProcessing: done } = schema;
export const PARTNER = 'payment';

/** Signed events are stored first and worked through later. Each is only a hint: the partner is asked for the truth before anything changes. */
export const createPartnerEvents = (ctx: AppContext, s: { collections: Collections; payouts: Payouts; refunds: Refunds }) => {
  /** What is stored. The payer's name stays with the partner. */
  const keep = (event: ParsedEvent): Record<string, unknown> => {
    const d = (event.data ?? {}) as Record<string, unknown>;
    return Object.fromEntries(['ref', 'amount', 'amount_received', 'payer_name_match', 'failure_reason'].filter((k) => d[k] !== undefined).map((k) => [k, d[k]]));
  };
  /** In the webhook's transaction. A repeat finds its processing row and queues nothing (E4). */
  const received = async (event: ParsedEvent, tx: Tx): Promise<void> => {
    const [row] = await q(tx).select({ id: e.id }).from(e).where(and(eq(e.partner, PARTNER), eq(e.eventId, event.eventId)));
    const fresh = await q(tx).insert(done).values({ eventId: row!.id }).onConflictDoNothing().returning({ id: done.eventId });
    if (fresh.length > 0) await ctx.emit(tx, { type: 'partner.event_received', aggregate: 'partner_event', aggregateId: row!.id, payload: { event_row_id: row!.id } });
  };

  const act = async (type: PartnerEventType, payload: unknown, by: Partner): Promise<string> => {
    const { ref } = PARTNER_EVENTS['dispute.created'].partial().parse(payload);
    if (type === 'partner.other' || !ref) return 'ignored';
    if (type === 'dispute.created') return s.collections.disputed(ref, by);
    if (type.startsWith('collection.')) return s.collections.apply(await ctx.adapters.payment.getCollection(ref), by);
    return type.startsWith('payout.') ? s.payouts.settle(ref, by) : s.refunds.settle(ref, by);
  };
  const process = async (id: Uuid, again = false): Promise<void> => {
    const [row] = await ctx.db.primary.select({ event: e, state: done }).from(e).innerJoin(done, eq(done.eventId, e.id)).where(eq(e.id, id));
    if (!row || (row.state.processedAt && !again)) return;
    const save = (fields: Partial<typeof done.$inferInsert>) => ctx.db.primary.update(done).set({ attempts: sql`${done.attempts} + 1`, ...fields }).where(eq(done.eventId, id));
    try {
      const outcome = await act(row.event.type as PartnerEventType, row.event.payload, { type: 'partner', eventId: row.event.id });
      await save({ processedAt: ctx.clock.now(), outcome, lastError: null });
    } catch (err) {
      await save({ lastError: err instanceof Error ? err.name : 'error' }); // never the message: it could quote the event
      throw err;
    }
  };

  // ── Replays ─────────────────────────────────────────────────
  const replay = async (id: Uuid, by: Actor, reason: string): Promise<void> => {
    const [row] = await ctx.db.primary.select({ id: e.id, type: e.type }).from(e).where(eq(e.id, id));
    if (!row) throw fail('NOT_FOUND');
    await ctx.db.tx((tx) => ctx.audit(tx, { actor: by, action: 'partner_event.replayed', entity: { type: 'partner_event', id }, reason, evidence: { type: row.type } }));
    await process(id, true);
  };
  /** Uses the stored events and skips the HTTP check, which looks at when a delivery was signed (G-30). */
  const replaySince = async (since: Date, by: Actor, reason: string): Promise<number> => {
    // A restore can bring an event back without its processing row.
    const lost = await ctx.db.primary.select({ id: e.id }).from(e).leftJoin(done, eq(done.eventId, e.id)).where(and(eq(e.partner, PARTNER), isNull(done.eventId)));
    if (lost.length > 0) await ctx.db.primary.insert(done).values(lost.map((x) => ({ eventId: x.id }))).onConflictDoNothing();
    const rows = await ctx.db.primary.select({ id: e.id }).from(e).where(and(eq(e.partner, PARTNER), gte(e.receivedAt, since))).orderBy(e.receivedAt, e.id);
    for (const { id } of rows) await replay(id, by, reason);
    return rows.length;
  };
  return { keep, received, process, replay, replaySince };
};
export type PartnerEvents = ReturnType<typeof createPartnerEvents>;

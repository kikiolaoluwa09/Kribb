import { and, asc, desc, eq, isNull, lt, lte } from 'drizzle-orm';
import type { Kobo, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { assertRentAllowed } from '../../domain/deal/guards.js';
import { patchDeal } from '../../domain/deal/transition-deal.js';
import { q, schema } from '../../platform/db/index.js';
import { fail, invalidField } from '../../platform/errors/index.js';
import { newId } from '../../platform/ids.js';
import { addDays, addHours, lagosDate } from '../../platform/time/index.js';
import type { Deal, Room, User } from './room.js';
import type { Bid } from './status.js';
import { withoutContacts } from './text.js';

const { bids: b } = schema;
export interface NewBid { rent: Kobo; moveInOn: string; note?: string | undefined; replyWithinHours: 24 | 48 | 72 }

/**
 * Offers and counters. Every change locks the deal first, so two of them can't both win.
 * Nothing here reads the landlord's private minimum: an offer below it takes the same path as any other (E17).
 */
export const createBids = (ctx: AppContext, room: Room) => {
  const count = (event: string, side: string) => ctx.telemetry.bids.inc({ event, side });
  const facts = (x: Bid) => ({ deal_id: x.dealId, bid_id: x.id, number: x.number, side: x.side as 'renter' });
  const about = async (tx: Tx, deal: Deal, x: Bid) => ({ aggregate: 'deal' as const, aggregateId: deal.id, dealId: deal.id, audience: await room.audience(deal, tx), payload: facts(x) });
  const isPast = async (x: Bid, tx: Tx) => ctx.clock.now() >= (await ctx.windows.effectiveDeadline(x.expiresAt, { tx }));
  const activeOn = async (tx: Tx, dealId: Uuid): Promise<Bid | undefined> => (await q(tx).select().from(b).where(and(eq(b.dealId, dealId), eq(b.status, 'active'))))[0];
  const set = async (tx: Tx, id: Uuid, status: string): Promise<Bid> => (await q(tx).update(b).set({ status }).where(eq(b.id, id)).returning())[0]!;
  const expire = async (tx: Tx, deal: Deal, x: Bid) => {
    const gone = await set(tx, x.id, 'expired');
    await room.addMessage(tx, deal, { kind: 'bid', payload: { event: 'expired', bid_id: gone.id, number: gone.number } });
    await ctx.emit(tx, { type: 'bid.expired', ...(await about(tx, deal, gone)) });
    count('expired', gone.side);
  };

  /** The caller holds the deal's lock. */
  const place = async (tx: Tx, actor: User, deal: Deal, i: NewBid): Promise<Bid> => {
    const isRenter = actor.role === 'renter';
    await room.authorize(actor, isRenter ? 'offer.make' : 'counter.make', deal, { tx });
    if (deal.status !== 'NEGOTIATING' && !(isRenter && deal.status === 'INQUIRY')) throw fail('STATE_CHANGED', { current_state: deal.status });
    const now = ctx.clock.now();
    const days = await ctx.config.getConfig('bid.move_in_days', now);
    if (i.moveInOn < lagosDate(addDays(now, days.min))) throw invalidField('move_in_on', 'too_soon');
    if (i.moveInOn > lagosDate(addDays(now, days.max))) throw invalidField('move_in_on', 'too_far_ahead');
    const listing = await room.assertCanMove(deal, tx);
    if (deal.status === 'INQUIRY') await ctx.transitionDeal(tx, { dealId: deal.id, event: 'offer_made', actor, context: { offerRent: i.rent } });
    else await assertRentAllowed({ config: ctx.config, now }, listing, i.rent);

    const active = await activeOn(tx, deal.id);
    if (active) { if (await isPast(active, tx)) await expire(tx, deal, active); else await set(tx, active.id, 'superseded'); }
    const [last] = await q(tx).select({ number: b.number }).from(b).where(eq(b.dealId, deal.id)).orderBy(desc(b.number)).limit(1);
    const [bid] = await q(tx).insert(b).values({
      id: newId(), dealId: deal.id, number: (last?.number ?? 0) + 1, side: isRenter ? 'renter' : 'landlord_side', authorId: actor.id, annualRent: i.rent, moveInOn: i.moveInOn, note: withoutContacts(i.note), status: 'active', expiresAt: addHours(now, i.replyWithinHours), createdAt: now,
    }).returning();
    await room.addMessage(tx, deal, { kind: 'bid', senderId: actor.id, payload: { event: 'made', bid_id: bid!.id, number: bid!.number, side: bid!.side } });
    await ctx.emit(tx, { type: 'bid.created', ...(await about(tx, deal, bid!)) });
    count('created', bid!.side);
    return bid!;
  };
  const make = async (tx: Tx, actor: User, dealId: Uuid, i: NewBid): Promise<Bid> => place(tx, actor, await room.lock(tx, dealId), i);

  /** Says the same thing before and after the job has marked an expired bid. */
  const assertActive = async (tx: Tx, dealId: Uuid, bidId: Uuid): Promise<Bid> => {
    const [bid] = await q(tx).select().from(b).where(and(eq(b.id, bidId), eq(b.dealId, dealId)));
    if (!bid) throw fail('NOT_FOUND');
    if (bid.status === 'expired' || (bid.status === 'active' && (await isPast(bid, tx)))) throw fail('OFFER_EXPIRED');
    if (bid.status !== 'active') throw fail('BID_NOT_ACTIVE');
    return bid;
  };

  /** R12: the renter takes a counter, or the landlord takes an offer. The policy refuses an agent whichever bid it is. */
  const accept = async (tx: Tx, actor: User, dealId: Uuid, bidId: Uuid, expectedVersion?: number): Promise<{ bid: Bid; deal: Deal }> => {
    const deal = await room.lock(tx, dealId);
    await room.authorize(actor, actor.role === 'renter' ? 'counter.accept' : 'terms.accept', deal, { tx });
    await assertActive(tx, dealId, bidId);
    await room.assertCanMove(deal, tx);
    await ctx.transitionDeal(tx, { dealId, event: 'bid_accepted', actor, context: { bidId }, ...(expectedVersion === undefined ? {} : { expectedVersion }) });
    const bid = await set(tx, bidId, 'accepted');
    await patchDeal(tx, dealId, { moveInOn: bid.moveInOn });
    // The price and the terms built from it are saved together, or not at all.
    await ctx.ports.terms.buildForDeal(dealId, 'system', tx);
    await room.addMessage(tx, deal, { kind: 'bid', senderId: actor.id, payload: { event: 'accepted', bid_id: bid.id, number: bid.number } });
    await ctx.emit(tx, { type: 'bid.accepted', ...(await about(tx, deal, bid)) });
    count('accepted', bid.side);
    return { bid, deal: await room.get(dealId, tx) };
  };

  /** E24: puts the one before it back if it can still be answered. Otherwise nothing is on the table and the talks go on. */
  const withdraw = async (tx: Tx, actor: User, dealId: Uuid, bidId: Uuid): Promise<{ bid: Bid; restored: Bid | null; deal: Deal }> => {
    const deal = await room.lock(tx, dealId);
    await room.authorize(actor, actor.role === 'renter' ? 'offer.make' : 'counter.make', deal, { tx });
    const bid = await assertActive(tx, dealId, bidId);
    // The landlord may also take back a counter their agent made.
    if (bid.authorId !== actor.id && !(actor.role === 'landlord' && bid.side === 'landlord_side')) throw fail('ROLE_NOT_ALLOWED');
    const gone = await set(tx, bidId, 'withdrawn');
    const [previous] = await q(tx).select().from(b).where(and(eq(b.dealId, dealId), eq(b.status, 'superseded'), lt(b.number, bid.number))).orderBy(desc(b.number)).limit(1);
    const restored = previous && !(await isPast(previous, tx)) ? await set(tx, previous.id, 'active') : null;
    await room.addMessage(tx, deal, { kind: 'bid', senderId: actor.id, payload: { event: 'withdrawn', bid_id: gone.id, number: gone.number, restored_number: restored?.number ?? null } });
    const event = await about(tx, deal, gone);
    await ctx.emit(tx, { type: 'bid.withdrawn', ...event, payload: { ...event.payload, restored_bid_id: restored?.id ?? null } });
    count('withdrawn', gone.side);
    return { bid: gone, restored, deal };
  };

  // ── Jobs ────────────────────────────────────────────────────
  const due = (before: Date) => and(eq(b.status, 'active'), lte(b.expiresAt, before));
  const expireDue = async () => {
    const rows = await ctx.db.primary.select({ id: b.id, dealId: b.dealId }).from(b).where(due(ctx.clock.now())).orderBy(asc(b.expiresAt)).limit(500);
    for (const { id, dealId } of rows) await ctx.db.tx(async (tx) => {
      const deal = await room.lock(tx, dealId);
      const bid = await activeOn(tx, dealId);
      if (bid?.id === id && (await isPast(bid, tx))) await expire(tx, deal, bid);
    });
  };
  const remind = async () => {
    const now = ctx.clock.now();
    const rows = await ctx.db.primary.select({ id: b.id, dealId: b.dealId }).from(b).where(and(due(addHours(now, await ctx.config.getConfig('bid.remind_hours', now))), isNull(b.remindedAt))).orderBy(asc(b.expiresAt)).limit(500);
    for (const { id, dealId } of rows) await ctx.db.tx(async (tx) => {
      const deal = await room.lock(tx, dealId);
      const bid = await activeOn(tx, dealId);
      if (bid?.id !== id || bid.remindedAt || (await isPast(bid, tx))) return;
      await q(tx).update(b).set({ remindedAt: now }).where(eq(b.id, id));
      const event = await about(tx, deal, bid);
      await ctx.emit(tx, { type: 'bid.expiring', ...event, payload: { ...event.payload, expires_at: bid.expiresAt.toISOString() } });
    });
  };
  return { make, place, accept, withdraw, expireDue, remind };
};
export type Bids = ReturnType<typeof createBids>;

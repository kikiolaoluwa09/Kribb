import { and, eq, exists, inArray, lte, or, sql, type SQL } from 'drizzle-orm';
import type { Actor, DealStatus, DealView, ListingForDeal, MandateView, Role, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { mayShowAddress } from '../../policies/disclosure.js';
import type { Action } from '../../policies/matrix.js';
import type { Resource } from '../../policies/types.js';
import { q, schema } from '../../platform/db/index.js';
import { fail } from '../../platform/errors/index.js';
import { newId } from '../../platform/ids.js';
import { bps } from '../../platform/money/index.js';
import { lagosDate, lagosDayAt } from '../../platform/time/index.js';

const { deals: d, dealParticipants: p, dealMessages: msg, mandates: m, inspections: v } = schema;
export type Deal = typeof d.$inferSelect;
export type Mandate = typeof m.$inferSelect;
export type Participant = typeof p.$inferSelect;
export type User = Extract<Actor, { type: 'user' }>;
export interface Party { userId: Uuid; role: Role }
export type MessageKind = 'system' | 'bid' | 'inspection' | 'payment' | 'case';

export const system = (job: string): Actor => ({ type: 'system', job });
export const mandateView = (r: Mandate): MandateView => ({
  id: r.id, listingId: r.listingId, agentId: r.agentId, landlordId: r.landlordId, commissionBps: bps(r.commissionBps), commissionPayer: r.commissionPayer as 'renter' | 'landlord',
  editScope: r.editScope as MandateView['editScope'], startsOn: r.startsOn, endsOn: r.endsOn,
});
export const dealView = (r: Deal): DealView => ({
  id: r.id, reference: r.reference, status: r.status as DealStatus, listingId: r.listingId, renterId: r.renterId, landlordId: r.landlordId, agentId: r.agentId, currentTermsVersion: r.currentTermsVersion, agreedTermsVersion: r.agreedTermsVersion,
  payBy: r.payBy, moveInOn: r.moveInOn, renterConfirmedAt: r.renterConfirmedAt, landlordConfirmedAt: r.landlordConfirmedAt, heldForReportAt: r.heldForReportAt, version: r.version,
});

/** What mandates, bids, visits and chat share: who is in a deal, what they may do, and the message trail. */
export const createRoom = (ctx: AppContext) => {
  const today = () => lagosDate(ctx.clock.now());

  // ── Mandates ────────────────────────────────────────────────
  /** The end date is the last day. Asked by date, so the answer never waits for the nightly job. */
  const inForce = (r: Mandate): boolean => r.status === 'active' && r.endsOn >= today();
  const inForceSql = (): SQL => and(eq(m.status, 'active'), sql`${m.endsOn} >= ${today()}::date`)!;
  const activeMandate = async (listingId: Uuid, tx?: Tx): Promise<Mandate | null> =>
    (await ctx.db.on(tx).select().from(m).where(and(eq(m.listingId, listingId), inForceSql())))[0] ?? null;
  const endOf = (r: Mandate): Date => r.endedAt ?? lagosDayAt(r.endsOn, 1);
  /** FR-8.7: a visit this agent hosted that finished before the mandate did. A no-show isn't one. */
  const hosted = async (dealId: Uuid, agentId: Uuid, before: Date, tx?: Tx): Promise<boolean> => {
    const now = ctx.clock.now();
    return (await ctx.db.on(tx).select({ id: v.id }).from(v)
      .where(and(eq(v.dealId, dealId), eq(v.approverId, agentId), inArray(v.status, ['completed', 'confirmed']), lte(v.endsAt, before < now ? before : now))).limit(1)).length > 0;
  };
  /** Worked out from the mandate and the visits each time, so it gives the same answer whenever it is asked. */
  const dealMandate = async (deal: Pick<Deal, 'id' | 'mandateId'>, tx?: Tx): Promise<Mandate | null> => {
    if (!deal.mandateId) return null;
    const [row] = await ctx.db.on(tx).select().from(m).where(eq(m.id, deal.mandateId));
    if (!row) return null;
    return inForce(row) || (await hosted(deal.id, row.agentId, endOf(row), tx)) ? row : null;
  };
  /** The same rule for lists: the agent on this deal still has it. */
  const agentKeeps = (): SQL => exists(ctx.db.primary.select({ one: sql`1` }).from(m).where(and(
    eq(m.id, d.mandateId), eq(m.agentId, p.userId),
    or(inForceSql(), exists(ctx.db.primary.select({ one: sql`1` }).from(v).where(and(
      eq(v.dealId, d.id), eq(v.approverId, m.agentId), inArray(v.status, ['completed', 'confirmed']),
      sql`${v.endsAt} <= least(coalesce(${m.endedAt}, (${m.endsOn} + 1)::timestamp AT TIME ZONE 'Africa/Lagos'), ${ctx.clock.now().toISOString()}::timestamptz)`,
    )))),
  )));

  // ── Deals ───────────────────────────────────────────────────
  const find = async (id: Uuid, tx?: Tx): Promise<Deal | null> => (await ctx.db.on(tx).select().from(d).where(eq(d.id, id)))[0] ?? null;
  const get = async (id: Uuid, tx?: Tx): Promise<Deal> => { const row = await find(id, tx); if (!row) throw fail('NOT_FOUND'); return row; };
  const lock = async (tx: Tx, id: Uuid): Promise<Deal> => {
    const [row] = await q(tx).select().from(d).where(eq(d.id, id)).for('update');
    if (!row) throw fail('NOT_FOUND');
    return row;
  };
  const participants = (dealId: Uuid, tx?: Tx): Promise<Participant[]> => ctx.db.on(tx).select().from(p).where(eq(p.dealId, dealId));
  /** Everyone in the deal now. An agent whose mandate no longer covers it is left out, even before their access is marked as ended. */
  const parties = async (deal: Deal, tx?: Tx): Promise<Party[]> => {
    const [people, mandate] = [await participants(deal.id, tx), await dealMandate(deal, tx)];
    return people.filter((x) => x.accessEndedAt === null && (x.role !== 'agent' || mandate?.agentId === x.userId)).map((x) => ({ userId: x.userId, role: x.role as Role }));
  };
  const audience = async (deal: Deal, tx?: Tx): Promise<Uuid[]> => (await parties(deal, tx)).map((x) => x.userId);

  const authorize = async (actor: User, action: Action, deal: Deal, o: { tx?: Tx; accountStatus?: string; open?: boolean } = {}): Promise<Mandate | null> => {
    const mandate = await dealMandate(deal, o.tx);
    const people = await participants(deal.id, o.tx);
    const resource: Resource = {
      ownerId: deal.landlordId, participants: people.map((x) => ({ userId: x.userId, role: x.role as Role, accessEndedAt: x.accessEndedAt })),
      // `active` here means that it covers this deal, which outlives the mandate where the agent hosted a visit.
      mandate: mandate && { agentId: mandate.agentId, active: true, editScope: mandate.editScope, agencyOwnerId: null, teamSharing: false }, // G-70
      agentHostedInspection: mandate !== null && !inForce(mandate), open: o.open ?? true,
    };
    await ctx.authorize(actor, action, { resource, context: { accountStatus: o.accountStatus ?? 'active' }, entity: { type: 'deal', id: deal.id }, ...(o.tx ? { tx: o.tx } : {}) });
    return mandate;
  };

  /** R22: who answers visit requests on this deal. */
  const approver = async (deal: Deal, tx?: Tx): Promise<Party> => {
    const mandate = await dealMandate(deal, tx);
    return mandate ? { userId: mandate.agentId, role: 'agent' } : { userId: deal.landlordId, role: 'landlord' };
  };

  /**
   * Refuses a step towards a tenancy while the home is under a scam report (E21) or held for another renter (R18).
   * The listing is asked as well as the deal, because the event that marks the deal arrives a moment later.
   */
  const assertNotReported = async (deal: Deal, tx: Tx): Promise<ListingForDeal> => {
    const listing = await ctx.ports.listings.getForDeal(deal.listingId, tx);
    if (deal.heldForReportAt || listing?.pauseReason === 'report') throw fail('STATE_CHANGED', { current_state: deal.status, held_for_report: true });
    if (!listing || ['archived', 'rejected', 'let'].includes(listing.status)) throw fail('STATE_CHANGED', { current_state: deal.status, listing: 'closed' });
    return listing;
  };
  const assertCanMove = async (deal: Deal, tx: Tx): Promise<ListingForDeal> => {
    const listing = await assertNotReported(deal, tx);
    // This deal's own hold isn't another renter's.
    if ((listing.status === 'on_hold' || listing.status === 'unavailable') && ['INQUIRY', 'NEGOTIATING', 'TERMS_PENDING_LANDLORD'].includes(deal.status)) throw fail('LISTING_HELD');
    return listing;
  };

  // ── Messages ────────────────────────────────────────────────
  const addMessage = async (tx: Tx, deal: Deal, i: { kind: 'text' | MessageKind; senderId?: Uuid | null; body?: string; originalEnc?: Buffer; payload?: unknown }) => {
    const [row] = await q(tx).insert(msg).values({
      id: newId(), dealId: deal.id, senderId: i.senderId ?? null, kind: i.kind, body: i.body ?? null, masked: i.originalEnc !== undefined, originalEnc: i.originalEnc ?? null, payload: i.payload ?? null, createdAt: ctx.clock.now(),
    }).returning();
    await ctx.emit(tx, { type: 'deal.message.created', aggregate: 'deal', aggregateId: deal.id, dealId: deal.id, audience: await audience(deal, tx), payload: { deal_id: deal.id, message_id: row!.id, kind: i.kind, sender_id: i.senderId ?? null } });
    return row!;
  };

  // ── The place ───────────────────────────────────────────────
  /** R10, asked for one viewer at one moment. Null unless they may have the exact place now. */
  const exactPlace = async (deal: Deal, viewerId: Uuid): Promise<{ addressLine: string; lat: number; lng: number } | null> => {
    if (!(await audience(deal)).includes(viewerId)) return null;
    const mandate = await dealMandate(deal);
    const confirmed = viewerId === deal.renterId && (await ctx.ports.inspections.hasConfirmed(viewerId, deal.listingId));
    if (!mayShowAddress({ viewerId, ownerId: deal.landlordId, mandatedAgentId: mandate?.agentId ?? null, hasConfirmedInspection: confirmed })) return null;
    return ctx.ports.listings.exactLocation(deal.listingId).catch((e: unknown) => { if ((e as { code?: string }).code === 'NOT_FOUND') return null; throw e; });
  };

  return { today, inForce, inForceSql, activeMandate, hosted, dealMandate, agentKeeps, find, get, lock, participants, parties, audience, authorize, approver, assertNotReported, assertCanMove, addMessage, exactPlace };
};
export type Room = ReturnType<typeof createRoom>;

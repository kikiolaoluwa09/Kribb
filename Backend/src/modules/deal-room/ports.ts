import { and, eq, inArray } from 'drizzle-orm';
import type { DealPort, InspectionPort, MandatePort } from '../../contracts/index.js';
import { patchDeal } from '../../domain/deal/transition-deal.js';
import { schema } from '../../platform/db/index.js';
import { dealView, mandateView } from './room.js';
import type { Services } from './services.js';

const { inspections: v, deals: d } = schema;

export const mandatePort = ({ room, mandates }: Services): MandatePort => ({
  async active(listingId, tx) { const row = await room.activeMandate(listingId, tx); return row && mandateView(row); },
  async forDeal(dealId, tx) {
    const deal = await room.find(dealId, tx);
    const row = deal && (await room.dealMandate(deal, tx));
    return row ? mandateView(row) : null;
  },
  activeListingIds: mandates.activeListingIds,
});

/** A cancelled, declined or moved visit counts for nothing, so the address is hidden again on the next request. */
const SEEN = ['confirmed', 'completed', 'no_show'];
export const inspectionPort = ({ ctx, room, status }: Services): InspectionPort => ({
  hasConfirmed: async (renterId, listingId, tx) =>
    (await ctx.db.on(tx).select({ id: v.id }).from(v).innerJoin(d, eq(d.id, v.dealId)).where(and(eq(d.renterId, renterId), eq(d.listingId, listingId), inArray(v.status, SEEN))).limit(1)).length > 0,
  hasConfirmedOnDeal: async (dealId, tx) => (await ctx.db.on(tx).select({ id: v.id }).from(v).where(and(eq(v.dealId, dealId), inArray(v.status, SEEN))).limit(1)).length > 0,
  async hasCompletedOnDeal(dealId, tx) {
    const rows = await ctx.db.on(tx).select().from(v).where(and(eq(v.dealId, dealId), inArray(v.status, ['confirmed', 'completed'])));
    for (const r of rows) if ((await status.visit(r)) === 'completed') return true;
    return false;
  },
  async forViewer(id, userId) {
    const [row] = await ctx.db.primary.select().from(v).where(eq(v.id, id));
    if (!row) return null;
    const deal = await room.get(row.dealId);
    if (!(await room.audience(deal)).includes(userId)) return null;
    const [[home], place] = await Promise.all([ctx.ports.listings.summaries([deal.listingId]), room.exactPlace(deal, userId)]);
    return { id, dealId: deal.id, status: await status.visit(row), startsAt: row.startsAt, endsAt: row.endsAt, title: home?.title ?? '', areaName: home?.areaName ?? '', addressLine: place?.addressLine ?? null };
  },
});

export const dealPort = ({ room, deals }: Services): DealPort => ({
  async get(id, tx) { const row = await room.find(id, tx); return row && dealView(row); },
  lock: async (id, tx) => dealView(await room.lock(tx, id)),
  isParty: deals.isParty,
  async parties(id, tx) { const row = await room.find(id, tx); return row ? room.parties(row, tx) : []; },
  acceptedBid: deals.acceptedBid,
  getBid: deals.getBid,
  // Field by field: a caller that forces `heldForReportAt` or `agentId` past the types changes nothing.
  patch: (id, f, tx) => patchDeal(tx, id, {
    currentTermsVersion: f.currentTermsVersion!, agreedTermsVersion: f.agreedTermsVersion!, payBy: f.payBy!, moveInOn: f.moveInOn!, renterConfirmedAt: f.renterConfirmedAt!, landlordConfirmedAt: f.landlordConfirmedAt!,
  }),
  openFromLead: (i, tx) => deals.openFromLead(tx, i),
  systemMessage: (dealId, kind, payload, tx) => deals.systemMessage(tx, dealId, kind, payload),
  openDealIds: deals.openDealIds,
  openOnListing: deals.openOnListing,
  messagesForCase: deals.messagesForCase,
  idsInStatus: deals.idsInStatus,
});

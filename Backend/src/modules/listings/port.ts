import { and, asc, desc, eq, inArray, isNull, lte, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Actor, ListingForDeal, ListingPort, ListingSummary, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { can } from '../../policies/can.js';
import { q, schema } from '../../platform/db/index.js';
import { fail } from '../../platform/errors/index.js';
import { isPublished, type Limits, type Listing, type OwnerRole, type Store } from './store.js';

const { listings: l, listingVersions: v, areas } = schema;
const brief = {
  id: l.id, ownerId: l.ownerId, status: l.status, title: sql<string>`coalesce(${l.title}, '')`, areaId: l.areaId, areaName: sql<string>`coalesce(${areas.name}, '')`, bedrooms: l.bedrooms, bathrooms: l.bathrooms, annualRent: l.annualRent, createdAt: l.createdAt,
};
const criteria = z.object({
  area_ids: z.array(z.uuid()).default([]), budget_min: z.number().nullish(), budget_max: z.number().nullish(), bedrooms: z.array(z.number()).default([]),
});

/** The ways other modules may reach a listing. Only this file holds, lets or frees a home. */
export const createListingPort = (ctx: AppContext, store: Store): ListingPort => {
  const system = (job: string): Actor => ({ type: 'system', job });
  const forDeal = async (row: Listing, tx?: Tx): Promise<ListingForDeal> => ({
    id: row.id, ownerId: row.ownerId, status: row.status, showingMode: row.showingMode as 'agent' | 'direct', annualRent: row.annualRent!, cautionDeposit: row.cautionDeposit, openToOffers: row.openToOffers,
    pauseReason: row.pauseReason, earlyAccessUntil: row.earlyAccessUntil, currentVersion: row.currentVersion, title: row.title ?? '', areaName: (await store.area(row.areaId, tx))?.name ?? '',
  });
  const find = async (id: Uuid, tx?: Tx) => (await ctx.db.on(tx).select().from(l).where(and(eq(l.id, id), isNull(l.deletedAt))))[0] ?? null;
  const mine = async (id: Uuid, role: OwnerRole) => {
    if (role === 'landlord') return eq(l.ownerId, id);
    const ids = await ctx.ports.mandates.activeListingIds(id);
    return ids.length > 0 ? inArray(l.id, ids) : sql`false`;
  };

  return {
    async getForDeal(id, tx) { const row = await find(id, tx); return row && row.annualRent !== null ? forDeal(row, tx) : null; },
    async lock(id, tx) { return forDeal(await store.lock(tx, id), tx); },
    async privateMinimumFor(viewer, id) {
      const row = await find(id);
      return row && can(viewer, 'listing.view_private_minimum', { ownerId: row.ownerId }, { accountStatus: 'active' }).allowed ? row.privateMinimum : null;
    },
    async exactLocation(id) {
      const [row, { pin }] = [await store.get(id), await store.pins(id)];
      if (!row.addressLine || !pin) throw fail('NOT_FOUND');
      return { addressLine: row.addressLine, ...pin };
    },
    async isVisibleTo(viewer, id, at) {
      const row = await find(id);
      if (row?.status !== 'live') return false;
      if (!row.earlyAccessUntil || row.earlyAccessUntil <= at) return true;
      if (viewer.type !== 'user' && viewer.type !== 'staff') return false;
      if (viewer.type === 'user' && (viewer.id === row.ownerId || (await ctx.ports.mandates.active(id))?.agentId === viewer.id)) return true;
      const passHolder = viewer.type === 'user' && viewer.role === 'renter' && (await ctx.ports.entitlements.can(viewer.id, 'early_access', at)).allowed;
      return (viewer.type === 'staff' && viewer.roles.includes('listing_reviewer')) || can(viewer, 'listing.view_early_access', { passHolder }, { accountStatus: 'active' }).allowed;
    },

    // R18: one renter at a time. Repeating a call for the same deal changes nothing.
    async hold(id, dealId, until, tx) {
      const row = await store.lock(tx, id);
      if (row.heldByDealId === dealId && row.status === 'on_hold') { await store.save(tx, row, { holdUntil: until }); return; }
      if (row.heldByDealId || row.status === 'on_hold' || row.status === 'unavailable') throw fail('LISTING_HELD');
      await store.move(tx, row, 'on_hold', { actor: system('listing.hold'), reason: 'deal', set: { heldByDealId: dealId, holdUntil: until } });
    },
    async releaseHold(id, dealId, tx) {
      const row = await store.lock(tx, id);
      if (row.heldByDealId !== dealId || !['on_hold', 'unavailable'].includes(row.status)) return; // freed already, or held by someone else
      const reported = row.pauseReason === 'report';
      await store.move(tx, row, reported ? 'paused' : 'live', { actor: system('listing.release_hold'), reason: reported ? 'report' : 'deal_ended', set: { heldByDealId: null, holdUntil: null, pauseReason: reported ? 'report' : null } });
    },
    async markUnavailable(id, dealId, tx) {
      const row = await store.lock(tx, id);
      if (row.heldByDealId !== dealId) throw fail('LISTING_HELD');
      if (row.status !== 'unavailable') await store.move(tx, row, 'unavailable', { actor: system('listing.unavailable'), reason: 'deal', set: { holdUntil: null, pauseReason: row.pauseReason } });
    },
    async markLet(id, dealId, tx) {
      const row = await store.lock(tx, id);
      if (row.heldByDealId !== dealId) throw fail('LISTING_HELD');
      if (row.status !== 'let') await store.move(tx, row, 'let', { actor: system('listing.let'), reason: 'deal' });
    },

    async goLiveIfApproved(id, tx) {
      const [row] = await store.lockToGoLive(tx, [id]);
      if (row?.status !== 'in_review' || !row.approvedAt) return false;
      return (await store.goLive(tx, row, { actor: system('listing.go_live'), fresh: true, overLimit: 'pause', reason: 'approved' })).result === 'live';
    },
    async mandateChanged(id, tx) {
      const terms = store.agentTerms(await ctx.ports.mandates.active(id, tx));
      const row = await store.lock(tx, id);
      if (row.agentId === terms.agentId && row.agentCommissionBps === terms.agentCommissionBps && row.agentCommissionPayer === terms.agentCommissionPayer) return;
      await q(tx).update(l).set(terms).where(eq(l.id, id));
    },

    summaries: async (ids): Promise<ListingSummary[]> => (ids.length === 0 ? [] : ctx.db.primary.select(brief).from(l).leftJoin(areas, eq(areas.id, l.areaId)).where(inArray(l.id, [...new Set(ids)]))),
    async seekingAgent({ areaIds, exceptOwner, limit, after }) {
      const inArea = sql<boolean>`coalesce(${l.areaId} = ANY(${sql.param(areaIds)}::uuid[]), false)`;
      return ctx.db.primary.select({ ...brief, inArea }).from(l).leftJoin(areas, eq(areas.id, l.areaId)).where(and(
        inArray(l.status, ['in_review', 'live']), eq(l.showingMode, 'agent'), isNull(l.agentId), isNull(l.deletedAt), ne(l.ownerId, exceptOwner),
        after ? sql`(${inArea}, ${l.createdAt}, ${l.id}) < (${after.inArea}::boolean, ${after.createdAt.toISOString()}::timestamptz, ${after.id}::uuid)` : undefined,
      )).orderBy(desc(inArea), desc(l.createdAt), desc(l.id)).limit(limit);
    },
    approximateLocation: async (id) => (await store.pins(id)).publicPin,
    async lockForMandate(id, agentId, tx) {
      const { ownerId } = await store.get(id, tx);
      await store.lockLimits(tx, [ownerId, ...(agentId ? [agentId] : [])]);
      return forDeal(await store.lock(tx, id), tx);
    },
    async setShowingMode(id, mode, by, tx) {
      const row = await store.lock(tx, id);
      if (row.showingMode === mode) return;
      const next = await store.save(tx, row, { showingMode: mode });
      await ctx.audit(tx, { actor: by, action: 'listing.showing_mode', entity: { type: 'listing', id }, before: { showing_mode: row.showingMode }, after: { showing_mode: mode } });
      if (isPublished(next.status)) await store.snapshot(tx, next);
    },

    liveCount: (id, role, tx) => store.liveCount(id, role, tx),
    async pauseOverLimit(id, role, limit, tx) {
      await store.lockLimits(tx, [id]);
      const rows = await q(tx).select({ id: l.id }).from(l).where(and(await mine(id, role), eq(l.status, 'live'), isNull(l.deletedAt))).orderBy(desc(l.publishedAt), desc(l.id));
      let over = (await store.liveCount(id, role, tx)) - limit;
      const paused: Uuid[] = [];
      for (const { id: listingId } of rows) {
        if (over <= 0) break;
        if ((await ctx.ports.deals.openOnListing(listingId, tx)).length > 0) continue;
        const row = await store.lock(tx, listingId);
        if (row.status !== 'live') continue;
        await store.move(tx, row, 'paused', { actor: system('listing.plan_limit'), reason: 'plan_limit', set: { pauseReason: 'plan_limit', pausedForId: id } });
        paused.push(listingId);
        over -= 1;
      }
      return paused;
    },
    /** The one paused last comes back first, so the oldest homes stay up longest. */
    async resumePlanPaused(id, role, limit, tx) {
      const waiting = await q(tx).select({ id: l.id }).from(l).where(and(await mine(id, role), eq(l.status, 'paused'), eq(l.pauseReason, 'plan_limit'), eq(l.pausedForId, id), isNull(l.deletedAt))).orderBy(asc(l.publishedAt), asc(l.id));
      await store.lockToGoLive(tx, waiting.map((r) => r.id));
      const limits: Limits = { [role]: limit };
      const resumed: Uuid[] = [];
      for (const { id: listingId } of waiting) {
        if ((await store.liveCount(id, role, tx)) >= limit) break;
        const row = await store.lock(tx, listingId);
        if (row.status !== 'paused' || row.pauseReason !== 'plan_limit' || !row.approvedAt) continue;
        if ((await store.goLive(tx, row, { actor: system('listing.plan_limit'), fresh: false, overLimit: 'keep', reason: 'resumed', limits })).result === 'live') resumed.push(listingId);
      }
      return resumed;
    },
    async touchRefreshed(ids, at, tx) {
      if (ids.length > 0) await q(tx).update(l).set({ refreshedAt: at }).where(and(inArray(l.id, ids), eq(l.status, 'live')));
    },

    async publishedVersion(id, at) {
      const [row] = await ctx.db.primary.select({ version: v.version, snapshot: v.snapshot }).from(v).where(and(eq(v.listingId, id), lte(v.publishedAt, at))).orderBy(desc(v.version)).limit(1);
      return row ?? null;
    },
    /** For leads: how well each of this person's live homes fits what a renter wants, from 0 to 100. */
    async matchForCriteria(id, wanted) {
      const w = criteria.parse(wanted);
      const rows = await ctx.db.replica.select({ id: l.id, areaId: l.areaId, bedrooms: l.bedrooms, fits: sql<boolean>`${l.annualRent} BETWEEN ${w.budget_min ?? 0}::bigint AND ${w.budget_max ?? Number.MAX_SAFE_INTEGER}::bigint` })
        .from(l).where(and(or(await mine(id, 'landlord'), await mine(id, 'agent')), eq(l.status, 'live'), isNull(l.deletedAt)));
      const score = (r: (typeof rows)[number]) =>
        (w.area_ids.length === 0 || w.area_ids.includes(r.areaId!) ? 40 : 0) + (r.fits ? 40 : 0) + (w.bedrooms.length === 0 || w.bedrooms.some((b) => Math.min(b, 4) === r.bedrooms) ? 20 : 0);
      return rows.map((r) => ({ listingId: r.id, score: score(r) })).filter((r) => r.score > 0).sort((a, b) => b.score - a.score);
    },
  };
};

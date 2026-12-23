import { and, asc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import type { Actor, MandateView, Role, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import type { Action } from '../../policies/matrix.js';
import type { Resource } from '../../policies/types.js';
import { q, schema } from '../../platform/db/index.js';
import { fail } from '../../platform/errors/index.js';
import { addHours } from '../../platform/time/index.js';
import { streetWords } from './text.js';

const { listings: l, listingMedia: m, listingVersions: v, areas } = schema;
export type Listing = typeof l.$inferSelect;
export type Media = typeof m.$inferSelect;
export type User = Extract<Actor, { type: 'user' }>;
export type Staff = Extract<Actor, { type: 'staff' }>;
export const STATUSES = ['draft', 'in_review', 'changes_requested', 'rejected', 'live', 'paused', 'on_hold', 'unavailable', 'let', 'archived'] as const;
export type Status = (typeof STATUSES)[number];
export type PauseReason = 'owner' | 'plan_limit' | 'report' | 'stale';
export interface Point { lat: number; lng: number }

/** 6.4. on_hold, unavailable and let are reached only from port.ts. */
const NEXT: Record<Status, readonly Status[]> = {
  draft: ['in_review', 'archived'],
  in_review: ['changes_requested', 'rejected', 'live', 'paused', 'archived'],
  changes_requested: ['in_review', 'rejected', 'archived'],
  rejected: ['archived'],
  live: ['in_review', 'paused', 'on_hold', 'rejected', 'archived'],
  paused: ['in_review', 'live', 'rejected', 'archived'],
  on_hold: ['live', 'unavailable', 'paused'], // paused: reported while held, so it doesn't come back live (G-71)
  unavailable: ['live', 'let', 'paused'],
  let: ['archived'],
  archived: [],
};
/** Take up a place in the plan's live limit. A held home counts, because it comes back live if the deal falls through (G-68). */
export const COUNTED = ['live', 'on_hold', 'unavailable'] as const;
/** Renters can see these, so an edit to one is a new version. */
export const isPublished = (s: string): boolean => (COUNTED as readonly string[]).includes(s);
const COMPLETE = new Set<string>(['live', 'on_hold', 'unavailable', 'in_review', 'paused']);

/** Used in place of the plan's own limits while a plan is changing (07). */
export interface Limits { landlord?: number | null; agent?: number | null }
export interface Move { actor: Actor; reason?: string | null; note?: string | undefined; set?: Record<string, unknown>; evidence?: unknown }

export const createStore = (ctx: AppContext) => {
  const get = async (id: Uuid, tx?: Tx): Promise<Listing> => {
    const [row] = await ctx.db.on(tx).select().from(l).where(and(eq(l.id, id), isNull(l.deletedAt)));
    if (!row) throw fail('NOT_FOUND');
    return row;
  };
  const lock = async (tx: Tx, id: Uuid): Promise<Listing> => {
    const [row] = await q(tx).select().from(l).where(and(eq(l.id, id), isNull(l.deletedAt))).for('update');
    if (!row) throw fail('NOT_FOUND');
    return row;
  };
  /** Taken before counting live listings: two at once must not both see a free place. Taken before the row lock, always in that order. */
  const lockLimits = async (tx: Tx, people: Uuid[]): Promise<void> => {
    for (const id of [...new Set(people)].sort()) await q(tx).execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`listing-limit:${id}`}, 0))`);
  };
  /** Everyone whose limit these listings count against: the owner, and the agent if there is one. */
  const lockToGoLive = async (tx: Tx, ids: Uuid[]): Promise<Listing[]> => {
    const owners = ids.length === 0 ? [] : await q(tx).select({ id: l.id, ownerId: l.ownerId }).from(l).where(inArray(l.id, ids));
    const agents = await Promise.all(owners.map((o) => ctx.ports.mandates.active(o.id, tx)));
    await lockLimits(tx, [...owners.map((o) => o.ownerId), ...agents.flatMap((a) => (a ? [a.agentId] : []))]);
    const rows: Listing[] = [];
    for (const id of [...ids].sort()) rows.push(await lock(tx, id));
    return rows;
  };

  /** Saves and moves the version on. `set` may hold SQL, for points. */
  const save = async (tx: Tx, row: Listing, set: Record<string, unknown>): Promise<Listing> =>
    (await q(tx).update(l).set({ ...set, version: row.version + 1 }).where(eq(l.id, row.id)).returning())[0]!;

  const audienceOf = (row: Listing): Uuid[] => [row.ownerId, ...(row.agentId ? [row.agentId] : [])];
  /** The only code that changes a listing's status. The caller holds the row lock. */
  const move = async (tx: Tx, row: Listing, to: Status, o: Move): Promise<Listing> => {
    const from = row.status as Status;
    if (!NEXT[from].includes(to)) throw fail('STATE_CHANGED', { current_state: from });
    const next = await save(tx, row, { status: to, pauseReason: null, pausedForId: null, ...o.set });
    const reason = o.reason ?? null;
    await ctx.audit(tx, { actor: o.actor, action: `listing.${to}`, entity: { type: 'listing', id: row.id }, before: { status: from }, after: { status: to, version: next.version }, ...(reason || o.note ? { reason: [reason, o.note].filter(Boolean).join(': ') } : {}), ...(o.evidence ? { evidence: o.evidence } : {}) });
    await ctx.emit(tx, { type: 'listing.status_changed', aggregate: 'listing', aggregateId: row.id, audience: audienceOf(next), payload: { listing_id: row.id, from, to, reason } });
    ctx.telemetry.listingTransitions.inc({ to, reason: !reason ? 'none' : reason.includes(',') ? 'several' : reason });
    return next;
  };

  const photos = (id: Uuid, tx?: Tx): Promise<Media[]> =>
    ctx.db.on(tx).select().from(m).where(and(eq(m.listingId, id), isNull(m.removedAt), ne(m.status, 'failed'), eq(m.kind, 'photo'))).orderBy(asc(m.position), asc(m.id));
  const video = async (id: Uuid, tx?: Tx): Promise<Media | null> =>
    (await ctx.db.on(tx).select().from(m).where(and(eq(m.listingId, id), isNull(m.removedAt), ne(m.status, 'failed'), eq(m.kind, 'video'))))[0] ?? null;
  const minPhotos = () => ctx.config.getConfig('listing.min_photos', ctx.clock.now());
  const assertPhotos = async (row: Listing, ready: number): Promise<void> => {
    const required = await minPhotos();
    if (COMPLETE.has(row.status) && ready < required) throw fail('PHOTOS_REQUIRED', { required, ready });
  };
  const pins = async (id: Uuid, tx?: Tx): Promise<{ pin: Point | null; publicPin: Point | null }> => {
    const at = (c: typeof l.pin | typeof l.publicPin) => ({ lat: sql<number | null>`ST_Y(${c}::geometry)`, lng: sql<number | null>`ST_X(${c}::geometry)` });
    const [r] = await ctx.db.on(tx).select({ pin: at(l.pin), publicPin: at(l.publicPin) }).from(l).where(eq(l.id, id));
    const point = (p: { lat: number | null; lng: number | null } | null | undefined) => (p && p.lat !== null && p.lng !== null ? { lat: p.lat, lng: p.lng } : null);
    return { pin: point(r?.pin), publicPin: point(r?.publicPin) };
  };
  const area = async (id: Uuid | null, tx?: Tx) => (id ? ((await ctx.db.on(tx).select({ id: areas.id, name: areas.name, lga: areas.lga }).from(areas).where(eq(areas.id, id)))[0] ?? null) : null);
  const searchText = async (tx: Tx, areaId: Uuid | null, address: string | null): Promise<string | null> => {
    const a = await area(areaId, tx);
    return [a?.name, a?.lga, address && streetWords(address)].filter(Boolean).join(' ') || null;
  };

  /**
   * What renters could see, kept as evidence. Cases and deals show it to both sides, so it holds neither the private minimum nor
   * the exact address. Written only when something in it changed.
   */
  const snapshot = async (tx: Tx, row: Listing): Promise<Listing> => {
    const [a, pictures, clip, { publicPin }] = [await area(row.areaId, tx), await photos(row.id, tx), await video(row.id, tx), await pins(row.id, tx)];
    const value = {
      title: row.title, description: row.description, bedrooms: row.bedrooms, bathrooms: row.bathrooms, floor_area_m2: row.floorAreaM2, features: row.features,
      annual_rent: row.annualRent, caution_deposit: row.cautionDeposit, open_to_offers: row.openToOffers, available_from: row.availableFrom, showing_mode: row.showingMode,
      area: a && { id: a.id, name: a.name }, public_pin: publicPin, checks: [...row.checks].sort(),
      photos: pictures.filter((p) => p.status === 'ready').map((p) => ({ id: p.id, key: p.storageKey, room_label: p.roomLabel })), video: clip?.status === 'ready' ? { id: clip.id, key: clip.storageKey } : null,
    };
    const same = await q(tx).select({ n: v.version }).from(v).where(and(eq(v.listingId, row.id), eq(v.version, row.currentVersion), sql`${v.snapshot} = ${JSON.stringify(value)}::jsonb`));
    if (same.length > 0) return row;
    const version = row.currentVersion + 1;
    await q(tx).insert(v).values({ listingId: row.id, version, snapshot: value, publishedAt: ctx.clock.now() });
    return (await q(tx).update(l).set({ currentVersion: version }).where(eq(l.id, row.id)).returning())[0]!;
  };

  // ── Limits and going live ───────────────────────────────────
  const count = async (ids: Uuid[] | { owner: Uuid }, tx?: Tx): Promise<number> => {
    if (Array.isArray(ids) && ids.length === 0) return 0;
    const [r] = await ctx.db.on(tx).select({ n: sql<number>`count(*)::int` }).from(l).where(and(Array.isArray(ids) ? inArray(l.id, ids) : eq(l.ownerId, ids.owner), inArray(l.status, [...COUNTED])));
    return r!.n;
  };
  const liveCount = async (id: Uuid, role: 'landlord' | 'agent', tx?: Tx) => count(role === 'landlord' ? { owner: id } : await ctx.ports.mandates.activeListingIds(id), tx);
  const planOf = async (id: Uuid, role: 'landlord' | 'agent', tx?: Tx) => { const p = await ctx.ports.entitlements.planFor(id, role, ctx.clock.now(), tx); return { plan: p.plan, limit: p.limits.live_listings }; };

  /**
   * Makes an approved listing live. The caller took lockToGoLive(). Returns `waiting` when an agent is to show it and none is
   * appointed yet (G-13), and `over_limit` when it was paused instead because the plan is full (G-69).
   */
  const overLimit = async (tx: Tx, row: Listing, mandate: MandateView | null, limits: Limits = {}) => {
    const people = [{ id: row.ownerId, role: 'landlord' as const }, ...(mandate ? [{ id: mandate.agentId, role: 'agent' as const }] : [])];
    for (const p of people) {
      const given = limits[p.role];
      const { plan, limit } = await planOf(p.id, p.role, tx);
      const max = given === undefined ? limit : given;
      if (max !== null && (await liveCount(p.id, p.role, tx)) >= max) return { ...p, plan, limit: max };
    }
    return null;
  };
  const goLive = async (tx: Tx, row: Listing, o: { actor: Actor; fresh: boolean; overLimit: 'pause' | 'refuse' | 'keep'; reason?: string; set?: Record<string, unknown>; limits?: Limits }): Promise<{ row: Listing; result: 'live' | 'waiting' | 'over_limit' }> => {
    const mandate = await ctx.ports.mandates.active(row.id, tx);
    if ((o.fresh || !row.publishedAt) && row.showingMode === 'agent' && !mandate) return { row: o.set ? await save(tx, row, o.set) : row, result: 'waiting' };
    const full = await overLimit(tx, row, mandate, o.limits);
    if (full) {
      if (o.overLimit === 'refuse') throw fail('LISTING_LIMIT_REACHED', { limit: full.limit, plan: full.plan, role: full.role });
      if (o.overLimit === 'keep') return { row, result: 'over_limit' };
      return { row: await move(tx, row, 'paused', { actor: o.actor, reason: 'plan_limit', set: { ...o.set, pauseReason: 'plan_limit', pausedForId: full.id } }), result: 'over_limit' };
    }
    const now = ctx.clock.now();
    const first = row.publishedAt === null;
    let next = await move(tx, row, 'live', {
      actor: o.actor, reason: o.reason ?? null,
      set: {
        ...o.set, ...agentTerms(mandate), availabilityConfirmedAt: now, availabilityStage: null,
        ...(first ? { publishedAt: now, refreshedAt: now, earlyAccessUntil: addHours(now, await ctx.config.getConfig('listing.early_access_hours', now)) } : {}),
      },
    });
    next = await snapshot(tx, next);
    if (first || o.fresh) await ctx.emit(tx, { type: 'listing.published', aggregate: 'listing', aggregateId: row.id, payload: { listing_id: row.id, version: next.currentVersion, area_id: next.areaId, early_access_until: next.earlyAccessUntil?.toISOString() ?? null } });
    return { row: next, result: 'live' };
  };
  const agentTerms = (mandate: MandateView | null) => ({ agentId: mandate?.agentId ?? null, agentCommissionBps: mandate?.commissionBps ?? null, agentCommissionPayer: mandate?.commissionPayer ?? null });

  /** Puts a listing in the reviewers' queue. An earlier approval no longer counts. */
  const sendForReview = async (tx: Tx, row: Listing, actor: Actor, reason: string): Promise<Listing> => {
    const now = ctx.clock.now();
    const hours = await ctx.config.getConfig('listing.review_hours', now);
    const fast = (await ctx.ports.entitlements.can(row.ownerId, 'fast_listing_review', now)).allowed;
    const set = { submittedAt: now, reviewDueAt: addHours(now, fast ? hours.fast : hours.standard), approvedAt: null, reviewReasons: [], reviewNote: null };
    return row.status === 'in_review' ? save(tx, row, set) : move(tx, row, 'in_review', { actor, reason, set });
  };

  // ── Permission ──────────────────────────────────────────────
  const mandateFact = (mandate: MandateView | null): NonNullable<Resource['mandate']> | null =>
    mandate && { agentId: mandate.agentId, active: true, editScope: mandate.editScope, agencyOwnerId: null, teamSharing: false }; // G-70: agency sharing comes with 07
  const authorize = async (actor: User, row: Listing, action: Action, tx?: Tx, editField?: Resource['editField']): Promise<void> => {
    const mandate = actor.role === 'agent' ? await ctx.ports.mandates.active(row.id, tx) : null;
    await ctx.authorize(actor, action, { resource: { ownerId: row.ownerId, mandate: mandateFact(mandate), ...(editField ? { editField } : {}) }, context: { accountStatus: 'active' }, entity: { type: 'listing', id: row.id }, ...(tx ? { tx } : {}) });
  };
  return {
    get, lock, lockLimits, lockToGoLive, save, move, audienceOf, photos, video, minPhotos, assertPhotos, pins, area, searchText, snapshot, count, liveCount, planOf, goLive, agentTerms, sendForReview, authorize,
  };
};
export type Store = ReturnType<typeof createStore>;
export type OwnerRole = Extract<Role, 'landlord' | 'agent'>;

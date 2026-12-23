import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { q, schema } from '../../platform/db/index.js';
import { fail, invalidField } from '../../platform/errors/index.js';
import { afterCursor, decodeCursor } from '../../platform/http/pagination.js';
import { newId } from '../../platform/ids.js';
import { lagosDate } from '../../platform/time/index.js';
import { CHECK_CODES } from './documents.js';
import { type Discovery, type Filters, findable, pastEarlyAccess } from './discovery.js';
import type { Jobs } from './jobs.js';
import { isPublished, type Store, type User } from './store.js';

const { listings: l, listingVersions: v, savedListings: h, savedSearches: s, savedSearchMatches: m, recentSearches: r } = schema;
/** The parts of a published version that a saved card shows. */
const published = z.object({ title: z.string(), annual_rent: z.number(), bedrooms: z.number(), area: z.object({ id: z.uuid(), name: z.string() }).nullable(), photos: z.array(z.object({ key: z.string() })) });
export const criteriaShape = z.strictObject({
  area_ids: z.array(z.uuid()).max(30).default([]), rent_min: z.int().positive().nullable().default(null), rent_max: z.int().positive().nullable().default(null),
  bedrooms: z.array(z.int().min(0).max(4)).max(5).default([]), checks: z.array(z.enum(CHECK_CODES)).max(CHECK_CODES.length).default([]),
}).refine((c) => c.rent_min === null || c.rent_max === null || c.rent_min <= c.rent_max, { path: ['rent_max'], message: 'below rent_min' });
export type Criteria = z.infer<typeof criteriaShape>;
export type AlertMode = 'instant' | 'daily';
const BATCH = 500;
const RECENT = 10;

export const createSaved = (ctx: AppContext, store: Store, discovery: Discovery, jobs: Jobs) => {
  // ── Homes ───────────────────────────────────────────────────
  const save = async (viewer: User, id: Uuid): Promise<void> => {
    const row = await discovery.open(viewer, id);
    const now = ctx.clock.now();
    await ctx.db.tx(async (tx) => {
      const added = await q(tx).insert(h).values({ userId: viewer.id, listingId: id, createdAt: now, rentAtSave: row.annualRent }).onConflictDoNothing().returning({ id: h.listingId });
      // Saving, removing and saving again on one day is one save.
      if (added.length > 0 && viewer.id !== row.ownerId) await jobs.record('save', id, ctx.crypto.hmac('listing-save', `${viewer.id}:${id}:${lagosDate(now)}`).toString('hex'), tx);
    });
  };
  const unsave = async (viewer: User, id: Uuid): Promise<void> => { await ctx.db.primary.delete(h).where(and(eq(h.userId, viewer.id), eq(h.listingId, id))); };
  /** Shown from the published version, so a paused home doesn't reveal changes nobody has reviewed. */
  const homes = async (viewer: User, o: { limit: number; cursor?: string | undefined }) => {
    const pass = await discovery.passHolder(viewer);
    const [rows, deals] = await Promise.all([
      ctx.db.primary.select({ id: h.listingId, savedAt: h.createdAt, rentAtSave: h.rentAtSave, status: l.status, snapshot: v.snapshot }).from(h).innerJoin(l, eq(l.id, h.listingId)).innerJoin(v, and(eq(v.listingId, l.id), eq(v.version, l.currentVersion)))
        .where(and(eq(h.userId, viewer.id), pastEarlyAccess(ctx.clock.now(), pass), afterCursor(decodeCursor('saved_at', o.cursor), h.createdAt, h.listingId, 'desc'))).orderBy(desc(h.createdAt), desc(h.listingId)).limit(o.limit + 1),
      ctx.ports.deals.openDealIds(viewer.id).then((ids) => Promise.all(ids.map((id) => ctx.ports.deals.get(id)))),
    ]);
    const mine = new Set(deals.map((d) => d?.listingId));
    return rows.map(({ snapshot, ...x }) => ({ ...x, home: published.parse(snapshot), inDeal: mine.has(x.id), available: isPublished(x.status) }));
  };

  // ── Searches ────────────────────────────────────────────────
  const own = async (tx: Tx, viewer: User, id: Uuid) => {
    const [row] = await q(tx).select().from(s).where(and(eq(s.id, id), eq(s.userId, viewer.id))).for('update');
    if (!row) throw fail('NOT_FOUND');
    return row;
  };
  const checkAreas = async (tx: Tx, ids: Uuid[]) => { for (const id of ids) if (!(await store.area(id, tx))) throw invalidField('criteria.area_ids', 'unknown'); };
  const searches = async (viewer: User, only?: Uuid, tx?: Tx) => {
    const pass = await discovery.passHolder(viewer);
    const rows = await ctx.db.on(tx).select().from(s).where(and(eq(s.userId, viewer.id), only ? eq(s.id, only) : undefined)).orderBy(desc(s.createdAt), desc(s.id));
    const fresh = rows.length === 0 ? [] : await ctx.db.on(tx).select({ id: m.searchId, n: sql<number>`count(*)::int` }).from(m).innerJoin(s, eq(s.id, m.searchId)).innerJoin(l, eq(l.id, m.listingId))
      .where(and(inArray(m.searchId, rows.map((x) => x.id)), sql`${m.matchedAt} > COALESCE(${s.lastOpenedAt}, ${s.createdAt})`, findable(ctx.clock.now(), pass))).groupBy(m.searchId);
    return rows.map((x) => ({ ...x, criteria: criteriaShape.parse(x.criteria), newMatches: fresh.find((f) => f.id === x.id)?.n ?? 0 }));
  };
  const addSearch = async (tx: Tx, viewer: User, b: { name: string; criteria: Criteria; alert_mode: AlertMode }) => {
    const max = await ctx.config.getConfig('listing.max_saved_searches', ctx.clock.now());
    await q(tx).execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`saved-searches:${viewer.id}`}, 0))`);
    const [{ n } = { n: 0 }] = await q(tx).select({ n: sql<number>`count(*)::int` }).from(s).where(eq(s.userId, viewer.id));
    if (n >= max) throw invalidField('criteria', `no more than ${max} saved searches`);
    await checkAreas(tx, b.criteria.area_ids);
    const id = newId();
    await q(tx).insert(s).values({ id, userId: viewer.id, name: b.name, criteria: b.criteria, alertMode: b.alert_mode, paused: false, createdAt: ctx.clock.now(), lastOpenedAt: ctx.clock.now() });
    return (await searches(viewer, id, tx))[0]!;
  };
  const changeSearch = (viewer: User, id: Uuid, b: { name?: string | undefined; criteria?: Criteria | undefined; alert_mode?: AlertMode | undefined; paused?: boolean | undefined; opened?: true | undefined }) => ctx.db.tx(async (tx) => {
    await own(tx, viewer, id);
    if (b.criteria) {
      await checkAreas(tx, b.criteria.area_ids);
      await q(tx).delete(m).where(eq(m.searchId, id)); // what the old search found
    }
    const set = { ...(b.name !== undefined ? { name: b.name } : {}), ...(b.criteria ? { criteria: b.criteria } : {}), ...(b.alert_mode ? { alertMode: b.alert_mode } : {}), ...(b.paused !== undefined ? { paused: b.paused } : {}), ...(b.opened ? { lastOpenedAt: ctx.clock.now() } : {}) };
    if (Object.keys(set).length > 0) await q(tx).update(s).set(set).where(eq(s.id, id));
    return (await searches(viewer, id, tx))[0]!;
  });
  const removeSearch = async (viewer: User, id: Uuid): Promise<void> => {
    if ((await ctx.db.primary.delete(s).where(and(eq(s.id, id), eq(s.userId, viewer.id))).returning({ id: s.id })).length === 0) throw fail('NOT_FOUND');
  };

  // ── Alerts ──────────────────────────────────────────────────
  /**
   * Runs when a home is published, and again when its early access ends. A match is stored once for each search and home, in the
   * transaction that sends the alert, so a repeated event sends nothing twice. In early access only pass holders are matched.
   */
  const match = async (listingId: Uuid): Promise<void> => {
    let after: Uuid | null = null;
    for (;;) {
      const last: Uuid | null = await ctx.db.tx(async (tx) => {
        const [row] = await q(tx).select().from(l).where(and(eq(l.id, listingId), isNull(l.deletedAt), sql`${l.status} = 'live'`)).for('share');
        if (!row) return null; // gone since
        const now = ctx.clock.now();
        const early = row.earlyAccessUntil !== null && row.earlyAccessUntil > now;
        const number = (k: string) => sql`(${s.criteria}->>${k})::bigint`;
        const found = await q(tx).select({ id: s.id, userId: s.userId, mode: s.alertMode }).from(s).where(and(
          eq(s.paused, false), sql`${s.userId} <> ${row.ownerId}`, after ? sql`${s.id} > ${after}` : undefined,
          sql`(${s.criteria}->'area_ids' = '[]'::jsonb OR ${s.criteria}->'area_ids' ? ${row.areaId})`, sql`COALESCE(${number('rent_min')}, 0) <= ${row.annualRent}::bigint`, sql`COALESCE(${number('rent_max')}, ${row.annualRent}::bigint) >= ${row.annualRent}::bigint`,
          sql`(${s.criteria}->'bedrooms' = '[]'::jsonb OR ${s.criteria}->'bedrooms' @> to_jsonb(${row.bedrooms}::int))`, sql`${s.criteria}->'checks' <@ ${JSON.stringify(row.checks)}::jsonb`,
        )).orderBy(asc(s.id)).limit(BATCH);
        for (const f of found) {
          if (early && !(await ctx.ports.entitlements.can(f.userId!, 'early_access', now)).allowed) continue;
          const instant = early || f.mode === 'instant';
          const added = await q(tx).insert(m).values({ searchId: f.id, listingId, matchedAt: now, notifiedAt: instant ? now : null }).onConflictDoNothing().returning({ id: m.searchId });
          if (added.length === 0 || !instant) continue;
          if (early) await ctx.emit(tx, { type: 'early_access.new_home', aggregate: 'saved_search', aggregateId: f.id, audience: [f.userId!], payload: { search_id: f.id, user_id: f.userId!, listing_id: listingId } });
          else await ctx.emit(tx, { type: 'saved_search.match', aggregate: 'saved_search', aggregateId: f.id, audience: [f.userId!], payload: { search_id: f.id, user_id: f.userId!, mode: 'instant', listing_ids: [listingId], total: 1 } });
        }
        return found.length === BATCH ? found.at(-1)!.id : null;
      });
      if (last === null) return;
      after = last;
    }
  };
  /** One message for each search with something new that is still available. */
  const daily = async (): Promise<void> => {
    const now = ctx.clock.now();
    const due = await ctx.db.primary.selectDistinct({ id: m.searchId, userId: s.userId }).from(m).innerJoin(s, eq(s.id, m.searchId)).where(and(isNull(m.notifiedAt), eq(s.paused, false)));
    for (const { id, userId } of due) {
      const pass = (await ctx.ports.entitlements.can(userId!, 'early_access', now)).allowed;
      await ctx.db.tx(async (tx) => {
        // Marked and read in one step, so two runs can't both send it.
        const rows = await q(tx).update(m).set({ notifiedAt: now }).where(and(eq(m.searchId, id), isNull(m.notifiedAt), inArray(m.listingId, q(tx).select({ id: l.id }).from(l).where(findable(now, pass))))).returning({ id: m.listingId, at: m.matchedAt });
        if (rows.length === 0) return;
        const ids = rows.sort((a, b) => b.at.getTime() - a.at.getTime() || (a.id < b.id ? 1 : -1)).map((x) => x.id);
        await ctx.emit(tx, { type: 'saved_search.match', aggregate: 'saved_search', aggregateId: id, audience: [userId!], payload: { search_id: id, user_id: userId!, mode: 'daily', listing_ids: ids.slice(0, 50), total: ids.length } });
      });
    }
  };

  // ── Recent searches ─────────────────────────────────────────
  /** Kept for the renter only. The same search again moves to the top. */
  const remember = async (viewer: User, f: Filters): Promise<void> => {
    const { bbox: _, ...rest } = f; // where someone moved the map isn't a search they'd repeat
    if (!rest.q && rest.area_ids.length + rest.bedrooms.length + rest.features.length + rest.checks.length === 0 && rest.rent_min === undefined && rest.rent_max === undefined && rest.bathrooms === undefined) return;
    await ctx.db.tx(async (tx) => {
      const same = JSON.stringify(rest);
      await q(tx).delete(r).where(and(eq(r.userId, viewer.id), sql`${r.criteria} = ${same}::jsonb`));
      await q(tx).insert(r).values({ id: newId(), userId: viewer.id, criteria: rest, searchedAt: ctx.clock.now() });
      await q(tx).delete(r).where(and(eq(r.userId, viewer.id), sql`${r.id} NOT IN (SELECT id FROM ${r} WHERE user_id = ${viewer.id} ORDER BY searched_at DESC, id DESC LIMIT ${RECENT})`));
    });
  };
  const recent = (viewer: User) => ctx.db.primary.select({ criteria: r.criteria, searchedAt: r.searchedAt }).from(r).where(eq(r.userId, viewer.id)).orderBy(desc(r.searchedAt), desc(r.id)).limit(RECENT);
  return { save, unsave, homes, searches, addSearch, changeSearch, removeSearch, match, daily, remember, recent };
};
export type Saved = ReturnType<typeof createSaved>;

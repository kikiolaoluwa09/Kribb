import { randomBytes } from 'node:crypto';
import { and, desc, eq, inArray, isNull, ne, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { RenterPreferences, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { can } from '../../policies/can.js';
import { mayShowAddress } from '../../policies/disclosure.js';
import { q, schema } from '../../platform/db/index.js';
import { fail, invalidField } from '../../platform/errors/index.js';
import { errorFields } from '../../platform/logger/index.js';
import { add, applyBps, bps, subtract } from '../../platform/money/index.js';
import { lagosDate } from '../../platform/time/index.js';
import type { Documents } from './documents.js';
import type { Jobs } from './jobs.js';
import { priceLines } from './pricing.js';
import { COUNTED, type Listing, type Point, type Store, type User } from './store.js';
import { newSlug } from './text.js';

const l = schema.listings;
export interface Bbox { west: number; south: number; east: number; north: number }
export interface Filters {
  q?: string | undefined; area_ids: Uuid[]; rent_min?: number | undefined; rent_max?: number | undefined; bedrooms: number[]; bathrooms?: number | undefined;
  features: string[]; checks: string[]; bbox?: Bbox | undefined; price_mode: 'rent' | 'total';
}
export const NO_FILTERS: Filters = { area_ids: [], bedrooms: [], features: [], checks: [], price_mode: 'rent' };
export const SORTS = ['recent', 'price_asc', 'price_desc', 'best_match'] as const;
export type Sort = (typeof SORTS)[number];
/** What a saved search keeps, and what a renter's profile says they want. */
export interface Wanted { area_ids: Uuid[]; rent_min?: number | null | undefined; rent_max?: number | null | undefined; bedrooms: number[]; checks?: string[] | undefined }

const cursorShape = z.object({
  sort: z.enum(SORTS), after: z.tuple([z.string().max(40), z.uuid()]).nullable(), // the last unsponsored home
  n: z.int().min(0), seed: z.string().regex(/^[0-9a-f]{8}$/), sponsored: z.int().min(0), shown: z.string().max(32), // the last sponsored one's place in the shuffle
});
type Cursor = z.infer<typeof cursorShape>;
const decode = (sort: Sort, text: string): Cursor => {
  let raw: unknown = null;
  try { raw = JSON.parse(Buffer.from(text, 'base64url').toString()); } catch { /* refused below */ }
  const c = cursorShape.safeParse(raw);
  if (!c.success || c.data.sort !== sort || (c.data.after && !KEY[sort].test(c.data.after[0]))) throw invalidField('cursor', 'invalid');
  return c.data;
};
const NUMBER = /^-?\d{1,18}$/;
const KEY: Record<Sort, RegExp> = { recent: /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d{1,6})?[+-]\d\d(:\d\d)?$/, price_asc: NUMBER, price_desc: NUMBER, best_match: NUMBER };
const MAX_BOOSTED = 1_000;

const uuids = (ids: readonly string[]) => sql`${sql.param([...ids])}::uuid[]`;
const texts = (v: readonly string[]) => sql`${sql.param([...v])}::text[]`;
const ints = (v: readonly number[]) => sql`${sql.param([...v])}::int[]`;
const like = (t: string) => `%${t.replace(/[\\%_]/g, '\\$&')}%`;
const at = (d: Date) => sql`${d.toISOString()}::timestamptz`;
const lat = sql<number>`ST_Y(${l.publicPin}::geometry)`;
const lng = sql<number>`ST_X(${l.publicPin}::geometry)`;
const big = (e: SQL) => sql<number>`${e}`.mapWith(Number);

/** A home inside its early-access window doesn't exist for anyone without a pass. Compared with the clock, not with the job that clears it. */
export const pastEarlyAccess = (now: Date, pass: boolean): SQL | undefined => (pass ? undefined : sql`(${l.earlyAccessUntil} IS NULL OR ${l.earlyAccessUntil} <= ${at(now)})`);
/** The literal 'live' lets Postgres use the partial indexes. */
export const findable = (now: Date, pass: boolean): SQL => and(sql`${l.status} = 'live'`, isNull(l.deletedAt), pastEarlyAccess(now, pass))!;
export const fits = (w: Wanted): SQL | undefined => and(
  w.area_ids.length ? sql`${l.areaId} = ANY(${uuids(w.area_ids)})` : undefined,
  w.rent_min ? sql`${l.annualRent} >= ${w.rent_min}::bigint` : undefined, w.rent_max ? sql`${l.annualRent} <= ${w.rent_max}::bigint` : undefined,
  w.bedrooms.length ? sql`${l.bedrooms} = ANY(${ints(w.bedrooms.map((b) => Math.min(b, 4)))})` : undefined, w.checks?.length ? sql`${l.checks} @> ${texts(w.checks)}` : undefined,
);

export const createDiscovery = (ctx: AppContext, store: Store, documents: Documents, jobs: Jobs) => {
  const passHolder = async (viewer: User): Promise<boolean> => {
    const passHolder = (await ctx.ports.entitlements.can(viewer.id, 'early_access', ctx.clock.now())).allowed;
    return can(viewer, 'listing.view_early_access', { passHolder }, { accountStatus: 'active' }).allowed;
  };
  const conditions = (f: Filters, total: SQL): SQL | undefined => {
    const price = f.price_mode === 'total' ? total : l.annualRent;
    return and(
      fits({ area_ids: f.area_ids, bedrooms: f.bedrooms, checks: f.checks }),
      f.rent_min !== undefined ? sql`${price} >= ${f.rent_min}::bigint` : undefined, f.rent_max !== undefined ? sql`${price} <= ${f.rent_max}::bigint` : undefined,
      f.rent_max !== undefined && f.price_mode === 'total' ? sql`${l.annualRent} <= ${f.rent_max}::bigint` : undefined, // always true if the total fits; it brings in the index
      f.bathrooms !== undefined ? sql`${l.bathrooms} >= ${f.bathrooms}::int` : undefined, f.features.length ? sql`${l.features} @> ${texts(f.features)}` : undefined,
      f.bbox ? inBox(f.bbox) : undefined,
      // Each side has its own index, over the street and estate names (never the number) and the public text.
      f.q ? sql`(${l.searchText} ILIKE ${like(f.q)} OR ${f.q} <% ${l.searchText} OR to_tsvector('english', ${l.title} || ' ' || COALESCE(${l.description}, '')) @@ websearch_to_tsquery('english', ${f.q}))` : undefined,
    );
  };
  /** The box is widened a little for the index, whose edges follow the globe, then checked exactly. Always the public pin. */
  const inBox = (b: Bbox): SQL => sql`${l.publicPin} && ST_MakeEnvelope(${b.west - 0.01}, ${b.south - 0.01}, ${b.east + 0.01}, ${b.north + 0.01}, 4326)::geography AND ${lng} BETWEEN ${b.west} AND ${b.east} AND ${lat} BETWEEN ${b.south} AND ${b.north}`;

  const cardColumns = async () => {
    const p = await priceLines(ctx);
    return {
      prices: p,
      columns: {
        id: l.id, title: l.title, areaId: l.areaId, bedrooms: l.bedrooms, bathrooms: l.bathrooms, annualRent: l.annualRent, cautionDeposit: l.cautionDeposit, commission: big(p.commission), renterFee: big(p.renterFee), total: big(p.total), checks: l.checks,
        showingMode: l.showingMode, earlyAccessUntil: l.earlyAccessUntil, availabilityStage: l.availabilityStage, refreshedAt: l.refreshedAt, lat, lng,
      },
    };
  };
  const saved = async (viewer: User, ids: Uuid[]): Promise<Set<Uuid>> => new Set(ids.length === 0 ? [] : (await ctx.db.primary.select({ id: schema.savedListings.listingId }).from(schema.savedListings).where(and(eq(schema.savedListings.userId, viewer.id), inArray(schema.savedListings.listingId, ids)))).map((r) => r.id));

  /** Points for how well a home fits. Nothing in it moves with the clock, or pages would overlap. */
  const score = (text: string | undefined, prefs: RenterPreferences | null): SQL => {
    const points = (n: number, when: SQL | undefined) => (when ? sql` + CASE WHEN ${when} THEN ${sql.raw(String(n))} ELSE 0 END` : sql``);
    const match = text ? sql`round(60 * GREATEST(word_similarity(${text}, ${l.searchText}), word_similarity(${text}, ${l.title})))::int` : sql`0`;
    if (!prefs) return sql`(${match} + 2 * cardinality(${l.checks}))`;
    return sql`(${match} + 2 * cardinality(${l.checks})${points(20, fits({ area_ids: prefs.areaIds, bedrooms: [] }))}${points(20, fits({ area_ids: [], bedrooms: [], rent_min: prefs.budgetMin, rent_max: prefs.budgetMax }))}${points(10, fits({ area_ids: [], bedrooms: prefs.bedrooms }))})`;
  };
  const orderFor = async (viewer: User, f: Filters, sort: Sort, total: SQL): Promise<{ key: SQL; type: SQL; down: boolean }> => {
    if (sort === 'recent') return { key: sql`${l.refreshedAt}`, type: sql`timestamptz`, down: true };
    if (sort === 'best_match') return { key: score(f.q, await ctx.ports.identity.preferences(viewer.id)), type: sql`int`, down: true };
    return { key: f.price_mode === 'total' ? total : sql`${l.annualRent}`, type: sql`bigint`, down: sort === 'price_desc' };
  };

  /**
   * Paid placement: in every group of `of` results, the places after the first go to boosted homes, so no `of` results in a row hold more
   * than `sponsored` of them. The cursor carries the count, which keeps that true across pages. Boosted homes beyond the places
   * available stay where the sort puts them, unlabelled because nothing was gained by paying (G-72).
   */
  const search = async (viewer: User, f: Filters, o: { sort: Sort; limit: number; cursor?: string | undefined }) => {
    const now = ctx.clock.now();
    const [pass, { prices, columns }, ratio, boosted] = await Promise.all([passHolder(viewer), cardColumns(), ctx.config.getConfig('boost.max_sponsored_ratio', now), ctx.ports.sponsored.boostedIds(now)]);
    const where = and(findable(now, pass), conditions(f, prices.total));
    const isSlot = (i: number) => i % ratio.of >= 1 && i % ratio.of <= ratio.sponsored;
    const cursor: Cursor = o.cursor ? decode(o.sort, o.cursor) : { sort: o.sort, after: null, n: 0, seed: randomBytes(4).toString('hex'), sponsored: -1, shown: '' };

    // The boosted homes that match, shuffled the same way on every page.
    const place = sql<string>`md5(${l.id}::text || ${cursor.seed})`;
    const paid = boosted.length === 0 || cursor.sponsored === 0 ? [] : await ctx.db.replica.select({ id: l.id, place }).from(l).where(and(sql`${l.id} = ANY(${uuids(boosted)})`, where)).orderBy(place).limit(MAX_BOOSTED);
    if (cursor.sponsored < 0) {
      const most = paid.length * ratio.of;
      const { n } = paid.length === 0 ? { n: 0 } : (await ctx.db.replica.select({ n: sql<number>`count(*)::int` }).from(ctx.db.replica.select({ one: sql`1`.as('one') }).from(l).where(where).limit(most).as('found')))[0]!;
      cursor.sponsored = Math.min(paid.length, Array.from({ length: n }, (_, i) => i).filter(isSlot).length);
    }
    const placed = paid.slice(0, cursor.sponsored);
    const waiting = placed.filter((p) => p.place > cursor.shown).slice(0, o.limit + 1);

    const { key, type, down } = await orderFor(viewer, f, o.sort, prices.total);
    const way = down ? sql`DESC` : sql`ASC`;
    const select = { ...columns, key: sql<string>`${key}::text` };
    const [organic, sponsored] = await Promise.all([
      ctx.db.replica.select(select).from(l).where(and(
        where, placed.length ? notInArray(l.id, placed.map((p) => p.id)) : undefined,
        cursor.after ? sql`(${key}, ${l.id}) ${down ? sql`<` : sql`>`} (${cursor.after[0]}::${type}, ${cursor.after[1]}::uuid)` : undefined,
      )).orderBy(sql`${key} ${way}`, sql`${l.id} ${way}`).limit(o.limit + 1),
      waiting.length ? ctx.db.replica.select(select).from(l).where(and(where, inArray(l.id, waiting.map((w) => w.id)))) : Promise.resolve([]),
    ]);
    const paidRows = waiting.flatMap((w) => sponsored.filter((r) => r.id === w.id).map((r) => ({ ...r, place: w.place })));
    const page: { row: (typeof organic)[number]; sponsored: boolean }[] = [];
    let next = cursor;
    let more = false;
    for (let used = 0, paidUsed = 0; ;) {
      const p = isSlot(cursor.n + page.length) ? paidRows[paidUsed] : undefined;
      const r = p ?? organic[used];
      if (!r) break;
      if (page.length === o.limit) { more = true; break; }
      page.push({ row: r, sponsored: p !== undefined });
      if (p) { paidUsed++; next = { ...next, shown: p.place }; } else { used++; next = { ...next, after: [r.key, r.id] }; }
    }
    return { page, saved: await saved(viewer, page.map((x) => x.row.id)), next_cursor: more ? Buffer.from(JSON.stringify({ ...next, n: cursor.n + page.length })).toString('base64url') : null };
  };

  /** Homes grouped on a grid that depends only on the zoom, so groups don't jump as the map moves. No paid placement here. */
  const map = async (viewer: User, f: Filters & { bbox: Bbox }) => {
    const [pass, prices] = await Promise.all([passHolder(viewer), priceLines(ctx)]);
    const cell = 2 ** Math.ceil(Math.log2(Math.max(f.bbox.east - f.bbox.west, f.bbox.north - f.bbox.south) / 8));
    const price = f.price_mode === 'total' ? prices.total : sql`${l.annualRent}`;
    return ctx.db.replica.select({ count: sql<number>`count(*)::int`, lat: sql<number>`avg(${lat})`, lng: sql<number>`avg(${lng})`, from: big(sql`min(${price})`), id: sql<Uuid>`min(${l.id}::text)` })
      .from(l).where(and(findable(ctx.clock.now(), pass), conditions(f, prices.total))).groupBy(sql`floor(${lng} / ${sql.raw(String(cell))})`, sql`floor(${lat} / ${sql.raw(String(cell))})`).orderBy(sql`count(*) DESC`, sql`min(${l.id}::text)`);
  };

  /** A home this renter may open: live, or held for someone, and past early access. Read from the primary, so a change counts at once. */
  const open = async (viewer: User, id: Uuid, tx?: Tx): Promise<Listing> => {
    const [row] = await ctx.db.on(tx).select().from(l).where(and(eq(l.id, id), isNull(l.deletedAt), inArray(l.status, [...COUNTED]), pastEarlyAccess(ctx.clock.now(), await passHolder(viewer))));
    if (!row) throw fail('NOT_FOUND');
    return row;
  };
  /** R10: decided again on every request. */
  const place = async (viewer: User, row: Listing): Promise<{ pin: Point; address: string | null }> => {
    const [pins, confirmed] = await Promise.all([store.pins(row.id), ctx.ports.inspections.hasConfirmed(viewer.id, row.id)]);
    const exact = mayShowAddress({ viewerId: viewer.id, ownerId: row.ownerId, mandatedAgentId: row.agentId, hasConfirmedInspection: confirmed });
    return exact && pins.pin ? { pin: pins.pin, address: row.addressLine } : { pin: pins.publicPin!, address: null };
  };
  const home = async (viewer: User, id: Uuid) => {
    const row = await open(viewer, id);
    const { prices } = await cardColumns();
    const person = async (who: Uuid) => { const [u, rating] = await Promise.all([ctx.ports.identity.getUser(who), ctx.ports.reviews.summary(who)]); return { id: who, firstName: u?.firstName ?? null, showName: u?.showFirstName ?? false, rating }; };
    const [where, labels, photos, video, area, isSaved, lines, landlord, agent, licensed] = await Promise.all([
      place(viewer, row), documents.labels(row), store.photos(id), store.video(id), store.area(row.areaId), saved(viewer, [id]),
      ctx.db.primary.select({ commission: big(prices.commission), renterFee: big(prices.renterFee), total: big(prices.total) }).from(l).where(eq(l.id, id)),
      person(row.ownerId), row.agentId ? person(row.agentId) : null, row.agentId ? ctx.ports.verification.isApproved({ type: 'user', id: row.agentId }, 'lasrera', ctx.clock.now()) : false,
    ]);
    // One a day for each renter, under a code that doesn't say who.
    const day = lagosDate(ctx.clock.now());
    const visitor = ctx.crypto.hmac('listing-view', `${viewer.id}:${id}:${day}`).toString('hex');
    if (viewer.id !== row.ownerId) await jobs.record('view', id, visitor).catch((e: unknown) => ctx.logger.warn('a view was not counted', errorFields(e)));
    return { row, ...where, labels, photos: photos.filter((p) => p.status === 'ready'), video: video?.status === 'ready' ? video : null, area, saved: isSaved.has(id), lines: lines[0]!, landlord, agent, licensed };
  };

  /** Near this one, about the same price and size. Ordered by fit alone: nothing here is paid for. */
  const similar = async (viewer: User, id: Uuid) => {
    const row = await open(viewer, id);
    const now = ctx.clock.now();
    const [pass, { columns }, near, { publicPin }] = await Promise.all([passHolder(viewer), cardColumns(), ctx.config.getConfig('listing.similar', now), store.pins(id)]);
    const rent = row.annualRent!;
    const spread = applyBps(rent, bps(near.rent_spread_bps));
    const rows = await ctx.db.replica.select(columns).from(l).where(and(
      findable(now, pass), ne(l.id, id), sql`${l.annualRent} BETWEEN ${subtract(rent, spread)}::bigint AND ${add(rent, spread)}::bigint`, sql`${l.bedrooms} BETWEEN ${row.bedrooms! - 1}::int AND ${row.bedrooms! + 1}::int`,
      or(eq(l.areaId, row.areaId!), sql`ST_DWithin(${l.publicPin}, ST_SetSRID(ST_MakePoint(${publicPin!.lng}, ${publicPin!.lat}), 4326)::geography, ${near.radius_m})`),
    )).orderBy(sql`(${l.areaId} = ${row.areaId}::uuid) DESC`, sql`abs(${l.bedrooms} - ${row.bedrooms}::int)`, sql`abs(${l.annualRent} - ${rent}::bigint)`, desc(l.id)).limit(10);
    return { rows, saved: await saved(viewer, rows.map((r) => r.id)) };
  };
  /** From the renter's own preferences and saved searches. Empty until they have some. */
  const picked = async (viewer: User, searches: Wanted[]) => {
    const now = ctx.clock.now();
    const prefs = await ctx.ports.identity.preferences(viewer.id);
    const wanted = [...(prefs ? [{ area_ids: prefs.areaIds, rent_min: prefs.budgetMin, rent_max: prefs.budgetMax, bedrooms: prefs.bedrooms }] : []), ...searches].flatMap((w) => fits(w) ?? []);
    if (wanted.length === 0) return { rows: [], saved: new Set<Uuid>(), needsPreferences: true };
    const [pass, { columns }] = await Promise.all([passHolder(viewer), cardColumns()]);
    const matched = sql.join(wanted.map((w) => sql`(${w})::int`), sql` + `);
    const rows = await ctx.db.replica.select(columns).from(l).where(and(findable(now, pass), or(...wanted))).orderBy(sql`(${matched}) DESC`, desc(l.refreshedAt), desc(l.id)).limit(20);
    return { rows, saved: await saved(viewer, rows.map((r) => r.id)), needsPreferences: false };
  };

  // ── Sharing ─────────────────────────────────────────────────
  const shareSlug = async (tx: Tx, viewer: User, id: Uuid): Promise<string> => {
    await open(viewer, id, tx);
    return (await q(tx).update(l).set({ shareSlug: sql`COALESCE(${l.shareSlug}, ${newSlug()})` }).where(eq(l.id, id)).returning({ slug: l.shareSlug }))[0]!.slug!;
  };
  /** For anyone with the link, signed in or not: never during early access, whoever shared it. */
  const preview = async (slug: string) => {
    const [row] = await ctx.db.primary.select().from(l).where(and(eq(l.shareSlug, slug), isNull(l.deletedAt), inArray(l.status, [...COUNTED]), pastEarlyAccess(ctx.clock.now(), false)));
    if (!row) throw fail('NOT_FOUND');
    const [area, photos, labels] = await Promise.all([store.area(row.areaId), store.photos(row.id), documents.labels(row)]);
    return { row, area, photos: photos.filter((p) => p.status === 'ready'), labels };
  };
  return { passHolder, search, map, open, home, similar, picked, shareSlug, preview };
};
export type Discovery = ReturnType<typeof createDiscovery>;
export type CardRow = Awaited<ReturnType<Discovery['similar']>>['rows'][number];

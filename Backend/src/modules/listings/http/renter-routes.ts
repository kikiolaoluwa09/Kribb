import { z } from 'zod';
import type { App } from '../../../platform/http/app.js';
import { fail } from '../../../platform/errors/index.js';
import { pageOf, pageQuery, toPage } from '../../../platform/http/pagination.js';
import { idempotent, uuidParam } from '../../../platform/http/request.js';
import { kobo, toWire, wireMoney } from '../../../platform/money/index.js';
import { defineView } from '../../../policies/serializer.js';
import { type CardRow, type Filters, NO_FILTERS, SORTS } from '../discovery.js';
import { CHECK_CODES } from '../documents.js';
import { REPORT_REASONS } from '../review.js';
import { criteriaShape } from '../saved.js';
import type { Services } from '../services.js';
import type { User } from '../store.js';
import { empty, renter, userOf } from './common.js';
import { areaView, checkLabelView, day, photoUrls, photoView, pointView, toPhoto, videoView, when } from './views.js';

// ── What comes in ─────────────────────────────────────────────
/** Comma-separated, as in ?bedrooms=2,3 */
const list = <T extends z.ZodType<unknown, string | number>>(item: T, max: number) => z.string().max(2_000).transform((s) => s.split(',').filter(Boolean)).pipe(z.array(item).max(max) as unknown as z.ZodType<z.infer<T>[], string[]>).optional().describe('Comma-separated');
const count = z.string().regex(/^[0-9]$/).transform(Number);
const amount = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional().describe('In kobo');
const bbox = z.string().max(100).describe('west,south,east,north in degrees').transform((s, c) => {
  const n = s.split(',').map((x) => (x.trim() === '' ? NaN : Number(x)));
  const [west, south, east, north] = n;
  if (n.length !== 4 || !n.every(Number.isFinite) || west! < -180 || east! > 180 || south! < -85 || north! > 85 || west! >= east! || south! >= north! || east! - west! > 5 || north! - south! > 5) { c.addIssue({ code: 'custom', message: 'west,south,east,north, up to 5 degrees across' }); return z.NEVER; }
  return { west: west!, south: south!, east: east!, north: north! };
});
const filters = {
  q: z.string().trim().min(2).max(80).optional().describe('An area, street or estate, or words from the listing'), area_ids: list(z.uuid(), 30), rent_min: amount, rent_max: amount, bedrooms: list(count.refine((n) => n <= 4), 5).describe('Comma-separated. 0 is a studio, 4 means 4 or more'),
  bathrooms: z.coerce.number().int().min(0).max(20).optional().describe('At least this many'), features: list(z.string().max(40), 20), checks: list(z.enum(CHECK_CODES), CHECK_CODES.length),
  price_mode: z.enum(['rent', 'total']).default('rent').describe('total: filter and sort by everything the renter would pay to move in'),
};
const toFilters = (x: { [K in keyof Filters]?: Filters[K] | undefined }): Filters => ({ q: x.q, area_ids: x.area_ids ?? [], rent_min: x.rent_min, rent_max: x.rent_max, bedrooms: x.bedrooms ?? [], bathrooms: x.bathrooms, features: x.features ?? [], checks: x.checks ?? [], bbox: x.bbox, price_mode: x.price_mode ?? 'rent' });

// ── What goes out ─────────────────────────────────────────────
const prices = { annual_rent: wireMoney, caution_deposit: wireMoney, agent_commission: wireMoney, renter_fee: wireMoney, renter_total: wireMoney.describe('Rent, deposit and, with an agent, their commission and the renter fee. The deal’s own terms decide what is charged') };
const homeCard = z.object({
  id: z.uuid(), title: z.string(), area: areaView.nullable(), bedrooms: z.int(), bathrooms: z.int(), annual_rent: wireMoney, renter_total: prices.renter_total, cover: z.object({ small: z.string(), medium: z.string() }).nullable(), checks: z.array(z.enum(CHECK_CODES)),
  pin: pointView.describe('Approximate'), has_agent: z.boolean(), early_access: z.boolean(), may_be_out_of_date: z.boolean().describe('Not confirmed as available for 14 days'), saved: z.boolean(), sponsored: z.boolean().describe('Paid placement. Always label it'),
}).meta({ id: 'HomeCard' });
type Card = z.infer<typeof homeCard>;
const forRenter = defineView<Card>()({ renter: Object.keys(homeCard.shape) as (keyof Card)[] });
const personView = z.object({ id: z.uuid(), first_name: z.string().nullable(), rating: z.object({ average: z.number().nullable(), count: z.int() }) });
const homeView = z.object({
  id: z.uuid(), status: z.enum(['live', 'on_hold', 'unavailable']), title: z.string(), description: z.string().nullable(), features: z.array(z.string()), bedrooms: z.int(), bathrooms: z.int(), floor_area_m2: z.int().nullable(), available_from: day.nullable(), open_to_offers: z.boolean(), ...prices,
  area: areaView.nullable(), location: z.object({ exact: z.boolean(), pin: pointView, address_line: z.string().nullable() }).describe('Approximate, with no address, until an inspection is confirmed'), nearby: z.array(z.object({ name: z.string(), kind: z.string(), distance_m: z.int() })).describe('Distances from the approximate pin'),
  photos: z.array(photoView), video: videoView.nullable(), checks: z.array(checkLabelView), showing_mode: z.enum(['agent', 'direct']), landlord: personView, agent: personView.extend({ license_checked: z.boolean() }).nullable(),
  early_access_until: when.nullable(), may_be_out_of_date: z.boolean(), availability_confirmed_at: when.nullable(), saved: z.boolean(), version: z.int().describe('The published version, for reports and deals'),
}).meta({ id: 'Home' });
type Home = z.infer<typeof homeView>;
/** R9, R10: no private minimum, no phone number, and no exact place outside `location`, which is decided for each viewer. */
const homeForRenter = defineView<Home>()({ renter: Object.keys(homeView.shape) as (keyof Home)[] });
const previewView = z.object({ status: z.enum(['live', 'on_hold', 'unavailable']), title: z.string(), area_name: z.string().nullable(), annual_rent: wireMoney, photos: z.array(photoView.omit({ id: true })), checks: z.array(checkLabelView) }).meta({ id: 'HomePreview' });
type Preview = z.infer<typeof previewView>;
/** A22: and nothing else. */
const forPublic = defineView<Preview>()({ public: ['status', 'title', 'area_name', 'annual_rent', 'photos', 'checks'] });
const savedHome = z.object({
  id: z.uuid(), title: z.string(), area_name: z.string().nullable(), bedrooms: z.int(), annual_rent: wireMoney, cover_url: z.string().nullable(), saved_at: when, availability: z.enum(['live', 'on_hold', 'unavailable', 'no_longer_available']),
  rent_when_saved: wireMoney.nullable().describe('Set only if the rent has changed since'), in_your_deals: z.boolean(),
});
const searchView = z.object({ id: z.uuid(), name: z.string(), criteria: criteriaShape, alert_mode: z.enum(['instant', 'daily']), paused: z.boolean(), new_matches: z.int().describe('Since it was last opened'), created_at: when }).meta({ id: 'SavedSearch' });
const cluster = z.object({ count: z.int(), lat: z.number(), lng: z.number(), from: wireMoney.describe('The lowest price here'), home_id: z.uuid().nullable().describe('Set when there is just one') });
const recentView = z.object({ data: z.array(z.object({ criteria: z.record(z.string(), z.unknown()), searched_at: when })) });

export const registerRenterRoutes = (app: App, s: Services): void => {
  const { ctx, discovery, saved, review } = s;
  const money = (n: number) => toWire(kobo(n));
  const toCards = async (rows: { row: CardRow; sponsored: boolean }[], mine: Set<string>): Promise<Card[]> => {
    const now = ctx.clock.now();
    const [areas, covers] = await Promise.all([s.areasOf(rows.map((r) => r.row)), s.coversOf(rows.map((r) => r.row.id))]);
    return rows.map(({ row: r, sponsored }) => {
      const cover = covers.get(r.id);
      return forRenter('renter', {
        id: r.id, title: r.title!, area: areas.get(r.areaId!) ?? null, bedrooms: r.bedrooms!, bathrooms: r.bathrooms!, annual_rent: toWire(r.annualRent!), renter_total: money(r.total), cover: cover ? (({ small, medium }) => ({ small, medium }))(photoUrls(ctx, cover)) : null,
        checks: r.checks as Card['checks'], pin: { lat: r.lat, lng: r.lng }, has_agent: r.showingMode === 'agent', early_access: r.earlyAccessUntil !== null && r.earlyAccessUntil > now, may_be_out_of_date: r.availabilityStage === 'stale', saved: mine.has(r.id), sponsored,
      });
    });
  };
  const results = async (viewer: User, f: Filters, o: Parameters<typeof discovery.search>[2]) => {
    const r = await discovery.search(viewer, f, o);
    return { data: await toCards(r.page, r.saved), next_cursor: r.next_cursor };
  };
  const unpaid = (rows: CardRow[]) => rows.map((row) => ({ row, sponsored: false }));

  app.get('/v1/feed', { config: { access: renter }, schema: { summary: 'New and refreshed homes', querystring: pageQuery(['recent']).extend({ area_ids: filters.area_ids }), response: { 200: pageOf(homeCard) } } }, async (req) =>
    results(userOf(req), { ...NO_FILTERS, area_ids: req.query.area_ids ?? [] }, req.query));
  app.get('/v1/search', {
    config: { access: renter }, schema: { summary: 'Find a home', description: 'Sponsored homes are at most 1 in every 5 results, across pages too. Keep the same filters when you send a cursor.', querystring: pageQuery(SORTS).extend({ ...filters, bbox: bbox.optional() }), response: { 200: pageOf(homeCard) } },
  }, async (req) => {
    const viewer = userOf(req);
    const f = toFilters(req.query);
    if (!req.query.cursor) await saved.remember(viewer, f);
    return results(viewer, f, req.query);
  });
  app.get('/v1/search/map', {
    config: { access: renter }, schema: { summary: 'Homes on the map, grouped', description: 'Every position is approximate.', querystring: z.strictObject({ ...filters, bbox }), response: { 200: z.object({ data: z.array(cluster) }) } },
  }, async (req) => {
    const round = (n: number) => Math.round(n * 1e6) / 1e6;
    const rows = await discovery.map(userOf(req), { ...toFilters(req.query), bbox: req.query.bbox });
    return { data: rows.map((r): z.infer<typeof cluster> => ({ count: r.count, lat: round(r.lat), lng: round(r.lng), from: money(r.from), home_id: r.count === 1 ? r.id : null })) };
  });
  app.get('/v1/search/recent', { config: { access: renter }, schema: { summary: 'My last 10 searches', response: { 200: recentView } } }, async (req) => ({
    data: (await saved.recent(userOf(req))).map((x) => ({ criteria: x.criteria as Record<string, unknown>, searched_at: x.searchedAt.toISOString() })),
  }));
  app.get('/v1/picked-for-you', {
    config: { access: renter }, schema: { summary: 'Homes that fit my preferences and saved searches', response: { 200: z.object({ data: z.array(homeCard), needs_preferences: z.boolean().describe('Nothing to go on yet') }) } },
  }, async (req) => {
    const viewer = userOf(req);
    const r = await discovery.picked(viewer, (await saved.searches(viewer)).map((x) => x.criteria));
    return { data: await toCards(unpaid(r.rows), r.saved), needs_preferences: r.needsPreferences };
  });

  app.get('/v1/homes/:id', { config: { access: renter }, schema: { summary: 'One home', params: uuidParam, response: { 200: homeView } } }, async (req) => {
    const h = await discovery.home(userOf(req), req.params.id);
    const { row: r } = h;
    const person = (x: typeof h.landlord, name: string | null) => ({ id: x.id, first_name: name, rating: { average: x.rating.average, count: x.rating.count } });
    return homeForRenter('renter', {
      id: r.id, status: r.status as 'live', title: r.title!, description: r.description, features: r.features, bedrooms: r.bedrooms!, bathrooms: r.bathrooms!, floor_area_m2: r.floorAreaM2, available_from: r.availableFrom, open_to_offers: r.openToOffers,
      annual_rent: toWire(r.annualRent!), caution_deposit: toWire(r.cautionDeposit), agent_commission: money(h.lines.commission), renter_fee: money(h.lines.renterFee), renter_total: money(h.lines.total),
      area: h.area, location: { exact: h.address !== null, pin: h.pin, address_line: h.address }, nearby: r.nearby, photos: h.photos.map((p) => toPhoto(ctx, p)), video: h.video ? { id: h.video.id, playback_url: h.video.storageKey, duration_s: h.video.durationS } : null, checks: h.labels,
      showing_mode: r.showingMode as 'agent', landlord: person(h.landlord, h.landlord.showName ? h.landlord.firstName : null), agent: h.agent ? { ...person(h.agent, h.agent.firstName), license_checked: h.licensed } : null,
      early_access_until: r.earlyAccessUntil && r.earlyAccessUntil > ctx.clock.now() ? r.earlyAccessUntil.toISOString() : null, may_be_out_of_date: r.availabilityStage === 'stale', availability_confirmed_at: r.availabilityConfirmedAt?.toISOString() ?? null, saved: h.saved, version: r.currentVersion,
    });
  });
  app.get('/v1/homes/:id/similar', { config: { access: renter }, schema: { summary: 'Homes like this one', params: uuidParam, response: { 200: z.object({ data: z.array(homeCard) }) } } }, async (req) => {
    const r = await discovery.similar(userOf(req), req.params.id);
    return { data: await toCards(unpaid(r.rows), r.saved) };
  });
  app.post('/v1/homes/:id/report', {
    config: { access: renter, idempotent: true }, schema: { summary: 'Report a home', description: 'Goes to our reviewers. The landlord isn’t told who reported it.', params: uuidParam, body: z.strictObject({ reason: z.enum(REPORT_REASONS), details: z.string().trim().min(1).max(1_000).optional() }), response: { 201: z.object({ id: z.uuid() }) } },
  }, async (req, reply) => {
    const viewer = userOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => { await discovery.open(viewer, req.params.id, tx); return { status: 201, body: { id: await review.report(tx, viewer.id, req.params.id, req.body) } }; });
  });
  app.post('/v1/homes/:id/share-link', {
    config: { access: renter, idempotent: true }, schema: { summary: 'A link anyone can open', description: 'It shows a short preview, with no address or phone number. A home in early access can’t be opened from it yet.', params: uuidParam, body: empty, response: { 200: z.object({ url: z.string(), slug: z.string() }) } },
  }, async (req, reply) => {
    const viewer = userOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => { const slug = await discovery.shareSlug(tx, viewer, req.params.id); return { status: 200, body: { slug, url: `${ctx.env.PUBLIC_WEB_URL?.replace(/\/$/, '') ?? ''}/h/${slug}` } }; });
  });
  app.get('/v1/public/listings/:slug', { config: { access: 'public', rateLimit: 'public_preview' }, schema: { summary: 'The preview behind a shared link', params: z.object({ slug: z.string().max(40) }), response: { 200: previewView } } }, async (req) => {
    if (!/^[2-9a-z]{16}$/.test(req.params.slug)) throw fail('NOT_FOUND');
    const p = await discovery.preview(req.params.slug);
    return forPublic('public', { status: p.row.status as 'live', title: p.row.title!, area_name: p.area?.name ?? null, annual_rent: toWire(p.row.annualRent!), photos: p.photos.map((x) => ({ room_label: x.roomLabel, urls: photoUrls(ctx, x.storageKey) })), checks: p.labels });
  });

  // ── Saved ───────────────────────────────────────────────────
  app.get('/v1/saved/homes', { config: { access: renter }, schema: { summary: 'Homes I saved', querystring: pageQuery(['saved_at']), response: { 200: pageOf(savedHome) } } }, async (req) =>
    toPage(await saved.homes(userOf(req), req.query), req.query.limit, 'saved_at', (r) => [r.savedAt!.toISOString(), r.id], ({ home, ...r }): z.infer<typeof savedHome> => ({
      id: r.id, title: home.title, area_name: home.area?.name ?? null, bedrooms: home.bedrooms, annual_rent: money(home.annual_rent), cover_url: home.photos[0] ? photoUrls(ctx, home.photos[0].key).small : null, saved_at: r.savedAt!.toISOString(),
      availability: r.available ? (r.status as 'live') : 'no_longer_available', rent_when_saved: r.rentAtSave !== null && r.rentAtSave !== home.annual_rent ? toWire(r.rentAtSave) : null, in_your_deals: r.inDeal,
    })));
  app.put('/v1/saved/homes/:id', { config: { access: renter }, schema: { summary: 'Save a home', params: uuidParam, response: { 204: z.null() } } }, async (req, reply) => { await saved.save(userOf(req), req.params.id); return reply.status(204).send(null); });
  app.delete('/v1/saved/homes/:id', { config: { access: renter }, schema: { summary: 'Remove a saved home', params: uuidParam, response: { 204: z.null() } } }, async (req, reply) => { await saved.unsave(userOf(req), req.params.id); return reply.status(204).send(null); });

  type Row = Awaited<ReturnType<typeof saved.searches>>[number];
  const toSearch = (r: Row): z.infer<typeof searchView> => ({ id: r.id, name: r.name ?? '', criteria: r.criteria, alert_mode: r.alertMode as 'daily', paused: r.paused ?? false, new_matches: r.newMatches, created_at: r.createdAt.toISOString() });
  const name = z.string().trim().min(1).max(60);
  const mode = z.enum(['instant', 'daily']);
  app.get('/v1/saved/searches', { config: { access: renter }, schema: { summary: 'My saved searches', response: { 200: z.object({ data: z.array(searchView) }) } } }, async (req) => ({ data: (await saved.searches(userOf(req))).map(toSearch) }));
  app.post('/v1/saved/searches', { config: { access: renter, idempotent: true }, schema: { summary: 'Save a search and get alerts', body: z.strictObject({ name, criteria: criteriaShape, alert_mode: mode.default('instant') }), response: { 201: searchView } } }, async (req, reply) => {
    const viewer = userOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 201, body: toSearch(await saved.addSearch(tx, viewer, req.body)) }));
  });
  app.patch('/v1/saved/searches/:id', {
    config: { access: renter }, schema: { summary: 'Change a saved search', description: 'Send opened: true when its results are opened, to start the count of new homes again.', params: uuidParam, body: z.strictObject({ name: name.optional(), criteria: criteriaShape.optional(), alert_mode: mode.optional(), paused: z.boolean().optional(), opened: z.literal(true).optional() }), response: { 200: searchView } },
  }, async (req) => toSearch(await saved.changeSearch(userOf(req), req.params.id, req.body)));
  app.delete('/v1/saved/searches/:id', { config: { access: renter }, schema: { summary: 'Delete a saved search', params: uuidParam, response: { 204: z.null() } } }, async (req, reply) => { await saved.removeSearch(userOf(req), req.params.id); return reply.status(204).send(null); });
};

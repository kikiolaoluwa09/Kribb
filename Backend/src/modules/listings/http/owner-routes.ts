import { and, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { schema } from '../../../platform/db/index.js';
import type { App } from '../../../platform/http/app.js';
import { afterCursor, decodeCursor, pageOf, pageQuery, toPage } from '../../../platform/http/pagination.js';
import { idempotent, idempotentWithProvider, requireIfMatch, uuidParam } from '../../../platform/http/request.js';
import { moneyIn, naira, wireMoney, toWire } from '../../../platform/money/index.js';
import { DOCUMENT_KINDS } from '../documents.js';
import { DOCUMENT_TYPES, PHOTO_TYPES, VIDEO_TYPES } from '../media.js';
import type { Services } from '../services.js';
import { type Listing, type User } from '../store.js';
import { NO_CONTACT, noContact } from '../text.js';
import { empty, everyRole, landlord, manager, userOf } from './common.js';
import { areaView, day, listingState, ownListing, photoUrls, statusView, toOwn, toState, when } from './views.js';

const l = schema.listings;
/** Lagos State, with a little room. */
const pin = z.strictObject({ lat: z.number().min(6.2).max(6.8), lng: z.number().min(2.6).max(4.4) });
const noNumbers = (s: z.ZodString) => s.refine(noContact, NO_CONTACT);
const roomLabel = noNumbers(z.string().trim().min(1).max(40));
const draftBody = z.strictObject({
  title: noNumbers(z.string().trim().min(5).max(80)).nullable().optional(), description: noNumbers(z.string().trim().max(2_000)).nullable().optional(),
  features: z.array(z.string().max(40)).max(40).optional().describe('Codes from listing_features in /v1/config'), bedrooms: z.int().min(0).max(4).nullable().optional().describe('0 is a studio, 4 means 4 or more'),
  bathrooms: z.int().min(0).max(20).nullable().optional(), floor_area_m2: z.int().min(5).max(10_000).nullable().optional(),
  annual_rent: moneyIn.nullable().optional(), caution_deposit: z.union([z.literal(0).transform(() => naira(0)), moneyIn]).optional(), private_minimum: moneyIn.nullable().optional().describe('Never shown to anyone but the landlord'),
  open_to_offers: z.boolean().optional(), available_from: day.nullable().optional(), address_line: z.string().trim().min(5).max(200).nullable().optional(), area_id: z.uuid().nullable().optional(), pin: pin.nullable().optional(), showing_mode: z.enum(['agent', 'direct']).nullable().optional(),
});
const size = z.int().positive();
const uploadBody = z.union([
  z.strictObject({ kind: z.literal('photo'), content_type: z.enum(PHOTO_TYPES), size, room_label: roomLabel, media_id: z.uuid().optional().describe('To send a failed or unfinished photo again') }),
  z.strictObject({ kind: z.literal('video'), content_type: z.enum(VIDEO_TYPES), size }),
  z.strictObject({ kind: z.literal('document'), content_type: z.enum(DOCUMENT_TYPES), size, media_id: z.uuid().optional() }),
]);
const uploadUrl = z.object({ media_id: z.uuid(), upload_url: z.string(), expires_at: when });
const ownCard = z.object({
  ...listingState.shape, title: z.string().nullable(), area: areaView.nullable(), annual_rent: wireMoney.nullable(), bedrooms: z.int().nullable(), cover_url: z.string().nullable(), published_at: when.nullable(),
  availability_stage: z.enum(['nudged', 'stale']).nullable(), created_at: when,
});
const places = z.object({ used: z.int(), limit: z.int().nullable(), plan: z.string() }).describe('Homes counted against the live limit');

export const registerOwnerRoutes = (app: App, s: Services): void => {
  const { ctx, store, drafts, media, documents } = s;
  const show = async (actor: User, r: Listing) => {
    const [area, pins, files, docs, undoable] = await Promise.all([store.area(r.areaId), store.pins(r.id), media.all(r.id), actor.role === 'landlord' ? documents.states(r) : Promise.resolve([]), actor.role === 'agent' ? drafts.undoable(r.id, actor.id) : Promise.resolve([])]);
    return toOwn(ctx, actor.id === r.ownerId && actor.role === 'landlord' ? 'owner' : 'agent', r, { area, ...pins, media: files, documents: docs, undoable });
  };

  app.post('/v1/listings', { config: { access: landlord, idempotent: true }, schema: { summary: 'Start a draft', body: draftBody, response: { 201: listingState } } }, async (req, reply) => {
    const actor = userOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 201, body: toState(await drafts.create(tx, actor, req.body)) }));
  });
  app.get('/v1/listings/:id', { config: { access: manager }, schema: { summary: 'The owner’s side of a listing', params: uuidParam, response: { 200: ownListing } } }, async (req) => {
    const actor = userOf(req);
    const row = await store.get(req.params.id);
    await store.authorize(actor, row, 'listing.manage');
    return show(actor, row);
  });
  app.patch('/v1/listings/:id', {
    config: { access: manager },
    schema: { summary: 'Save changes', description: 'Send the version you last saw in If-Match. A new rent or address sends a live listing back for review. An agent may change only what the mandate covers.', params: uuidParam, body: draftBody, response: { 200: ownListing } },
  }, async (req) => {
    const actor = userOf(req);
    return show(actor, await drafts.edit(actor, req.params.id, requireIfMatch(req), req.body));
  });
  app.delete('/v1/listings/:id', { config: { access: landlord }, schema: { summary: 'Archive a listing', description: 'Refused once an offer has been accepted.', params: uuidParam, response: { 204: z.null() } } }, async (req, reply) => {
    await drafts.archive(userOf(req), req.params.id);
    return reply.status(204).send(null);
  });

  app.get('/v1/me/listings', {
    config: { access: manager }, schema: { summary: 'My homes, newest first', querystring: pageQuery(['created_at']).extend({ status: statusView.optional() }), response: { 200: pageOf(ownCard).extend({ live: places }) } },
  }, async (req) => {
    const actor = userOf(req);
    const { limit, cursor, status } = req.query;
    const role = actor.role as 'landlord' | 'agent';
    const ids = role === 'agent' ? await ctx.ports.mandates.activeListingIds(actor.id) : [];
    const own = role === 'landlord' ? eq(l.ownerId, actor.id) : ids.length > 0 ? inArray(l.id, ids) : sql`false`;
    const [rows, used, plan] = await Promise.all([
      ctx.db.primary.select().from(l).where(and(own, isNull(l.deletedAt), status ? eq(l.status, status) : ne(l.status, 'archived'), afterCursor(decodeCursor('created_at', cursor), l.createdAt, l.id, 'desc'))).orderBy(desc(l.createdAt), desc(l.id)).limit(limit + 1),
      store.liveCount(actor.id, role), store.planOf(actor.id, role),
    ]);
    const [areas, covers] = await Promise.all([s.areasOf(rows), s.coversOf(rows.map((r) => r.id))]);
    return {
      ...toPage(rows, limit, 'created_at', (r) => [r.createdAt.toISOString(), r.id], (r): z.infer<typeof ownCard> => ({
        ...toState(r), title: r.title, area: areas.get(r.areaId ?? '') ?? null, annual_rent: r.annualRent === null ? null : toWire(r.annualRent), bedrooms: r.bedrooms, cover_url: covers.has(r.id) ? photoUrls(ctx, covers.get(r.id)!).small : null,
        published_at: r.publishedAt?.toISOString() ?? null, availability_stage: r.availabilityStage as 'stale' | null, created_at: r.createdAt.toISOString(),
      })), live: { used, limit: plan.limit, plan: plan.plan },
    };
  });
  app.post('/v1/me/listings/active-set', {
    config: { access: manager, idempotent: true }, schema: { summary: 'Choose which homes use the plan’s live places', description: 'The others are paused, not removed. Homes in a deal must stay in the list.', body: z.strictObject({ listing_ids: z.array(z.uuid()).max(500) }), response: { 200: z.object({ data: z.array(listingState) }) } },
  }, async (req, reply) => {
    const actor = userOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 200, body: { data: (await drafts.activeSet(tx, actor, req.body.listing_ids)).map(toState) } }));
  });

  // ── Files ───────────────────────────────────────────────────
  app.post('/v1/listings/:id/media/upload-url', {
    config: { access: manager, idempotent: true },
    schema: { summary: 'A link to send one photo, video or document to', description: 'Send the file with PUT. Then list a photo in media/order, or name a document in documents, to start its checks. A video needs no further call. Documents are for the landlord only.', params: uuidParam, body: uploadBody, response: { 201: uploadUrl } },
  }, async (req, reply) => {
    const actor = userOf(req);
    return idempotentWithProvider(ctx.idempotency, req, reply, async () => ({ status: 201, body: await media.uploadUrl(actor, req.params.id, req.body) }));
  });
  app.put('/v1/listings/:id/media/order', {
    config: { access: manager },
    schema: { summary: 'Set the photos and their order', description: 'The first is the cover. List every photo; one listed for the first time is taken as sent, and its checks start.', params: uuidParam, body: z.strictObject({ photos: z.array(z.strictObject({ id: z.uuid(), room_label: roomLabel.optional() })).max(100) }), response: { 200: ownListing } },
  }, async (req) => {
    const actor = userOf(req);
    return show(actor, await ctx.db.tx((tx) => media.arrange(tx, actor, req.params.id, req.body.photos)));
  });
  app.delete('/v1/listings/:id/media/:mediaId', { config: { access: manager }, schema: { summary: 'Remove a photo or the video', params: uuidParam.extend({ mediaId: z.uuid() }), response: { 204: z.null() } } }, async (req, reply) => {
    const actor = userOf(req);
    await ctx.db.tx((tx) => media.remove(tx, actor, req.params.id, req.params.mediaId));
    return reply.status(204).send(null);
  });
  app.post('/v1/listings/:id/documents', {
    config: { access: landlord, idempotent: true },
    schema: { summary: 'Hand in a document that was uploaded', description: 'Only reviewers see it. Renters see what was checked and when. A utility bill needs issued_on, within the last 3 months.', params: uuidParam, body: z.strictObject({ kind: z.enum(DOCUMENT_KINDS), media_id: z.uuid(), issued_on: day.optional() }), response: { 201: listingState } },
  }, async (req, reply) => {
    const actor = userOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 201, body: toState(await documents.add(tx, actor, req.params.id, req.body)) }));
  });
  app.post('/v1/listings/:id/submit', { config: { access: landlord, idempotent: true }, schema: { summary: 'Send for review', params: uuidParam, body: empty, response: { 200: listingState } } }, async (req, reply) => {
    const actor = userOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 200, body: toState(await drafts.submit(tx, actor, req.params.id)) }));
  });

  app.get('/v1/areas', { config: { access: everyRole }, schema: { summary: 'Find an area of Lagos by name', querystring: z.strictObject({ q: z.string().trim().max(60).default('') }), response: { 200: z.object({ data: z.array(areaView) }) } } }, async (req) => ({ data: await drafts.areaSearch(req.query.q) }));
};

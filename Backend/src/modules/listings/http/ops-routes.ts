import { z } from 'zod';
import { fail } from '../../../platform/errors/index.js';
import type { App } from '../../../platform/http/app.js';
import { pageOf, pageQuery, toPage } from '../../../platform/http/pagination.js';
import { idempotent, requireIfMatch, uuidParam } from '../../../platform/http/request.js';
import { toWire, wireMoney } from '../../../platform/money/index.js';
import { defineView } from '../../../policies/serializer.js';
import { CHANGE_REASONS, REJECT_REASONS, REPORT_REASONS, REPORT_STATUSES } from '../review.js';
import type { Services } from '../services.js';
import type { Status } from '../store.js';
import { empty, reviewer, staffOf } from './common.js';
import { areaView, day, documentView, listingState, photoView, pointView, statusView, toPhoto, toState, videoView, when } from './views.js';

const note = z.string().trim().min(1).max(500).optional().describe('The landlord sees this on changes and rejections');
const queueItem = z.object({
  id: z.uuid(), title: z.string(), area_name: z.string().nullable(), showing_mode: z.enum(['agent', 'direct']), annual_rent: wireMoney, submitted_at: when, due_at: when, overdue: z.boolean(), version: z.int(),
});
const reviewView = z.object({
  ...listingState.shape, title: z.string(), description: z.string().nullable(), features: z.array(z.string()), bedrooms: z.int(), bathrooms: z.int(), floor_area_m2: z.int().nullable(), annual_rent: wireMoney, caution_deposit: wireMoney, available_from: day.nullable(),
  showing_mode: z.enum(['agent', 'direct']), address_line: z.string(), area: areaView.nullable(), pin: pointView.nullable(), map_distance_m: z.int().nullable().describe('Between the landlord’s pin and where the map service puts the address'),
  owner: z.object({ id: z.uuid(), name: z.string(), identity_checked: z.boolean() }), documents: z.array(documentView.extend({ check_id: z.uuid().nullable().describe('Open it at /v1/ops/verifications/{id}') })),
  photos: z.array(photoView), video: videoView.nullable(), submitted_at: when.nullable(), due_at: when.nullable(), published_at: when.nullable(),
}).meta({ id: 'ListingForReview' });
type ReviewModel = z.infer<typeof reviewView>;
/** R9: no private minimum here, and no field for one. */
const forStaff = defineView<ReviewModel>()({ staff: Object.keys(reviewView.shape) as (keyof ReviewModel)[] });
const reportItem = z.object({
  id: z.uuid(), listing_id: z.uuid(), title: z.string().nullable(), listing_status: statusView, pause_reason: z.string().nullable(), reason: z.enum(REPORT_REASONS), details: z.string().nullable(), reporter_id: z.uuid(), status: z.enum(REPORT_STATUSES), created_at: when, handled_at: when.nullable(),
});

export const registerOpsRoutes = (app: App, s: Services): void => {
  const { ctx, store, review, documents, media } = s;
  app.get('/v1/ops/listings/review-queue', { config: { access: reviewer }, schema: { summary: 'Listings waiting for review, most urgent first', querystring: pageQuery(['review_due_at']), response: { 200: pageOf(queueItem) } } }, async (req) => {
    await review.authorize(staffOf(req), null, req.ip);
    const now = ctx.clock.now();
    return toPage(await review.queue(req.query), req.query.limit, 'review_due_at', ({ row }) => [row.reviewDueAt!.toISOString(), row.id], ({ row: r, area }): z.infer<typeof queueItem> => ({
      id: r.id, title: r.title!, area_name: area, showing_mode: r.showingMode as 'agent', annual_rent: toWire(r.annualRent!), submitted_at: r.submittedAt!.toISOString(), due_at: r.reviewDueAt!.toISOString(), overdue: r.reviewDueAt! < now, version: r.version,
    }));
  });
  app.get('/v1/ops/listings/reports', { config: { access: reviewer }, schema: { summary: 'Homes that renters reported, oldest first', querystring: pageQuery(['created_at']).extend({ status: z.enum(REPORT_STATUSES).default('open') }), response: { 200: pageOf(reportItem) } } }, async (req) => {
    await review.authorize(staffOf(req), null, req.ip);
    return toPage(await review.reports(req.query), req.query.limit, 'created_at', (r) => [r.report.createdAt!.toISOString(), r.report.id], ({ report: r, ...x }): z.infer<typeof reportItem> => ({
      id: r.id, listing_id: r.listingId!, title: x.title, listing_status: x.listingStatus as Status, pause_reason: x.pauseReason, reason: r.reason as 'scam', details: r.details, reporter_id: r.reporterId!, status: r.status as 'open', created_at: r.createdAt!.toISOString(), handled_at: r.handledAt?.toISOString() ?? null,
    }));
  });
  app.get('/v1/ops/listings/:id', { config: { access: reviewer }, schema: { summary: 'A listing to review, with its address', description: 'Opening it is recorded.', params: uuidParam, response: { 200: reviewView } } }, async (req) => {
    const r = await store.get(req.params.id);
    if (r.submittedAt === null || r.annualRent === null) throw fail('NOT_FOUND'); // a draft isn't ours to read
    await review.authorize(staffOf(req), r.id, req.ip, 'listing.view_for_review');
    const [owner, area, pins, files, docs, identity] = await Promise.all([
      ctx.ports.identity.getUser(r.ownerId), store.area(r.areaId), store.pins(r.id), media.all(r.id), documents.states(r), ctx.ports.verification.isApproved({ type: 'user', id: r.ownerId }, 'identity', ctx.clock.now()),
    ]);
    const clip = files.find((f) => f.kind === 'video' && f.status === 'ready');
    return forStaff('staff', {
      ...toState(r), title: r.title!, description: r.description, features: r.features, bedrooms: r.bedrooms!, bathrooms: r.bathrooms!, floor_area_m2: r.floorAreaM2, annual_rent: toWire(r.annualRent), caution_deposit: toWire(r.cautionDeposit), available_from: r.availableFrom,
      showing_mode: r.showingMode as 'agent', address_line: r.addressLine!, area, pin: pins.pin, map_distance_m: r.geocodeDistanceM, owner: { id: r.ownerId, name: owner ? `${owner.firstName} ${owner.lastName}` : '', identity_checked: identity },
      documents: docs.map((d) => ({ kind: d.kind, state: d.state, issued_on: d.issuedOn, check_id: d.checkId })), photos: files.filter((f) => f.kind === 'photo' && f.status === 'ready').map((f) => toPhoto(ctx, f)),
      video: clip ? { id: clip.id, playback_url: clip.storageKey, duration_s: clip.durationS } : null, submitted_at: r.submittedAt?.toISOString() ?? null, due_at: r.reviewDueAt?.toISOString() ?? null, published_at: r.publishedAt?.toISOString() ?? null,
    });
  });

  app.post('/v1/ops/listings/:id/approve', {
    config: { access: reviewer, idempotent: true },
    schema: { summary: 'Approve a listing, or clear a report', description: 'Send the version you reviewed in If-Match. Each document must be approved first. A listing paused or flagged for a report goes back to normal.', params: uuidParam, body: empty, response: { 200: listingState } },
  }, async (req, reply) => {
    const staff = staffOf(req);
    await review.authorize(staff, req.params.id, req.ip);
    const expected = requireIfMatch(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 200, body: toState(await review.approve(tx, staff, req.params.id, expected)) }));
  });
  app.post('/v1/ops/listings/:id/request-changes', {
    config: { access: reviewer, idempotent: true }, schema: { summary: 'Ask the landlord to fix something', params: uuidParam, body: z.strictObject({ reasons: z.array(z.enum(CHANGE_REASONS)).min(1).max(7), note }), response: { 200: listingState } },
  }, async (req, reply) => {
    const staff = staffOf(req);
    await review.authorize(staff, req.params.id, req.ip);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 200, body: toState(await review.requestChanges(tx, staff, req.params.id, req.body)) }));
  });
  app.post('/v1/ops/listings/:id/reject', {
    config: { access: reviewer, idempotent: true }, schema: { summary: 'Refuse a listing for good', params: uuidParam, body: z.strictObject({ reason: z.enum(REJECT_REASONS), note }), response: { 200: listingState } },
  }, async (req, reply) => {
    const staff = staffOf(req);
    await review.authorize(staff, req.params.id, req.ip);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 200, body: toState(await review.reject(tx, staff, req.params.id, req.body)) }));
  });
  app.post('/v1/ops/listings/:id/pause', {
    config: { access: reviewer, idempotent: true }, schema: { summary: 'Take a reported home down at once', description: 'A home held for a deal is flagged instead: the deal is stopped, and the home can’t come back until the report is cleared.', params: uuidParam, body: z.strictObject({ note }), response: { 200: listingState } },
  }, async (req, reply) => {
    const staff = staffOf(req);
    await review.authorize(staff, req.params.id, req.ip);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 200, body: toState(await review.pause(tx, staff, req.params.id, req.body)) }));
  });
  app.post('/v1/ops/listings/:id/dismiss-reports', {
    config: { access: reviewer, idempotent: true }, schema: { summary: 'Close a home’s open reports without acting', params: uuidParam, body: empty, response: { 200: z.object({ dismissed: z.int() }) } },
  }, async (req, reply) => {
    const staff = staffOf(req);
    await review.authorize(staff, req.params.id, req.ip);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 200, body: { dismissed: await review.dismissReports(tx, staff, req.params.id) } }));
  });
};

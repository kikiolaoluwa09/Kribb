import { z } from 'zod';
import type { AppContext } from '../../../context.js';
import { defineView } from '../../../policies/serializer.js';
import { toWire, wireMoney, type WireMoney } from '../../../platform/money/index.js';
import { variantKey } from '../../../platform/uploads/index.js';
import { CHECK_CODES, DOCUMENT_KINDS, DOCUMENT_STATES, type DocumentState } from '../documents.js';
import { STATUSES, type Listing, type Media, type Point, type Status } from '../store.js';

export const when = z.iso.datetime();
export const day = z.iso.date();
export const pointView = z.object({ lat: z.number(), lng: z.number() });
export const areaView = z.object({ id: z.uuid(), name: z.string(), lga: z.string() }).meta({ id: 'Area' });
export const statusView = z.enum(STATUSES);
export const checkLabelView = z.object({ kind: z.enum(CHECK_CODES), label: z.string().describe('What was checked and when (R13)'), checked_at: when }).meta({ id: 'HomeCheck' });
const urls = z.object({ small: z.string(), medium: z.string(), large: z.string() });
export const photoView = z.object({ id: z.uuid(), room_label: z.string().nullable(), urls }).meta({ id: 'HomePhoto' });
export const videoView = z.object({ id: z.uuid(), playback_url: z.string(), duration_s: z.int().nullable() });
const ownPhoto = z.object({ id: z.uuid(), room_label: z.string().nullable(), status: z.enum(['uploading', 'processing', 'ready', 'failed']), reason: z.string().nullable(), urls: urls.nullable() });
const ownVideo = z.object({ id: z.uuid(), status: z.enum(['uploading', 'processing', 'ready', 'failed']), reason: z.string().nullable(), playback_url: z.string().nullable(), duration_s: z.int().nullable() });
export const documentView = z.object({ kind: z.enum(DOCUMENT_KINDS), state: z.enum(DOCUMENT_STATES), issued_on: day.nullable() });

export const mediaUrl = (ctx: Pick<AppContext, 'env'>, key: string): string => `${ctx.env.PUBLIC_MEDIA_URL?.replace(/\/$/, '') ?? ''}/${key}`;
export const photoUrls = (ctx: Pick<AppContext, 'env'>, key: string) => ({ small: mediaUrl(ctx, variantKey(key, 400)), medium: mediaUrl(ctx, variantKey(key, 800)), large: mediaUrl(ctx, variantKey(key, 1600)) });
export const toPhoto = (ctx: Pick<AppContext, 'env'>, p: Media): z.infer<typeof photoView> => ({ id: p.id, room_label: p.roomLabel, urls: photoUrls(ctx, p.storageKey) });

// ── The owner's side ──────────────────────────────────────────
export const listingState = z.object({ id: z.uuid(), status: statusView, pause_reason: z.string().nullable(), version: z.int(), waiting_for_agent: z.boolean().describe('Approved, and will go live when an agent is appointed') }).meta({ id: 'ListingState' });
/** What writes return. It holds nothing private, because idempotency keeps a copy of the answer. */
export const toState = (r: Listing): z.infer<typeof listingState> => ({ id: r.id, status: r.status as Status, pause_reason: r.pauseReason, version: r.version, waiting_for_agent: r.status === 'in_review' && r.approvedAt !== null });

export const ownListing = z.object({
  ...listingState.shape, title: z.string().nullable(), description: z.string().nullable(), features: z.array(z.string()), bedrooms: z.int().nullable(), bathrooms: z.int().nullable(), floor_area_m2: z.int().nullable(),
  annual_rent: wireMoney.nullable(), caution_deposit: wireMoney, private_minimum: wireMoney.nullable().optional().describe('Only for the landlord'), open_to_offers: z.boolean(), available_from: day.nullable(),
  address_line: z.string().nullable().optional(), area: areaView.nullable(), pin: pointView.nullable().optional(), public_pin: pointView.nullable(), showing_mode: z.enum(['agent', 'direct']).nullable(),
  photos: z.array(ownPhoto), video: ownVideo.nullable(), documents: z.array(documentView).optional(), checks: z.array(z.enum(CHECK_CODES)),
  submitted_at: when.nullable(), review_due_at: when.nullable(), review_reasons: z.array(z.string()), review_note: z.string().nullable().optional(), published_at: when.nullable(), early_access_until: when.nullable(),
  availability_confirmed_at: when.nullable(), availability_stage: z.enum(['nudged', 'stale']).nullable(), created_at: when,
  undoable_edits: z.array(z.object({ id: z.uuid(), field: z.enum(['photos', 'description', 'features']), at: when })).optional().describe('Only for the agent: their own edits that can still be undone'),
}).meta({ id: 'OwnListing' });
type OwnModel = z.infer<typeof ownListing>;
const shared = [
  'id', 'status', 'pause_reason', 'version', 'waiting_for_agent', 'title', 'description', 'features', 'bedrooms', 'bathrooms', 'floor_area_m2', 'annual_rent', 'caution_deposit', 'open_to_offers', 'available_from', 'area', 'public_pin', 'showing_mode',
  'photos', 'video', 'checks', 'submitted_at', 'review_due_at', 'review_reasons', 'published_at', 'early_access_until', 'availability_confirmed_at', 'availability_stage', 'created_at', 'address_line', 'pin',
] as const satisfies readonly (keyof OwnModel)[];
/** R9: the private minimum is on the landlord's list and on no other. */
const ownView = defineView<OwnModel>()({ owner: [...shared, 'private_minimum', 'documents', 'review_note'], agent: [...shared, 'undoable_edits'] });

const iso = (d: Date | null) => d?.toISOString() ?? null;
const money = (n: Listing['annualRent']): WireMoney | null => (n === null ? null : toWire(n));
export const toOwn = (ctx: Pick<AppContext, 'env'>, viewer: 'owner' | 'agent', r: Listing, x: { area: z.infer<typeof areaView> | null; pin: Point | null; publicPin: Point | null; media: Media[]; documents: DocumentState[]; undoable: NonNullable<OwnModel['undoable_edits']> }): OwnModel => {
  const clip = x.media.find((p) => p.kind === 'video' && p.status !== 'failed') ?? x.media.find((p) => p.kind === 'video');
  const model: OwnModel = {
    ...toState(r), title: r.title, description: r.description, features: r.features, bedrooms: r.bedrooms, bathrooms: r.bathrooms, floor_area_m2: r.floorAreaM2, annual_rent: money(r.annualRent), caution_deposit: toWire(r.cautionDeposit),
    private_minimum: money(r.privateMinimum), open_to_offers: r.openToOffers, available_from: r.availableFrom, address_line: r.addressLine, area: x.area, pin: x.pin, public_pin: x.publicPin, showing_mode: r.showingMode as 'agent' | null,
    photos: x.media.filter((p) => p.kind === 'photo').map((p) => ({ id: p.id, room_label: p.roomLabel, status: p.status as 'ready', reason: p.failureReason, urls: p.status === 'ready' ? photoUrls(ctx, p.storageKey) : null })),
    video: clip ? { id: clip.id, status: clip.status as 'ready', reason: clip.failureReason, playback_url: clip.status === 'ready' ? clip.storageKey : null, duration_s: clip.durationS } : null,
    documents: x.documents.map((d) => ({ kind: d.kind, state: d.state, issued_on: d.issuedOn })), checks: r.checks as OwnModel['checks'],
    submitted_at: iso(r.submittedAt), review_due_at: iso(r.reviewDueAt), review_reasons: r.reviewReasons, review_note: r.reviewNote, published_at: iso(r.publishedAt), early_access_until: iso(r.earlyAccessUntil),
    availability_confirmed_at: iso(r.availabilityConfirmedAt), availability_stage: r.availabilityStage as 'nudged' | null, created_at: r.createdAt.toISOString(), undoable_edits: x.undoable,
  };
  return ownView(viewer, model);
};

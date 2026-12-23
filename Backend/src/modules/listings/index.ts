import type { VideoEvent } from '../../contracts/adapters.js';
import type { AppContext, KribbModule } from '../../context.js';
import { registerWebhook } from '../../platform/http/webhooks.js';
import { registerLifecycleRoutes } from './http/lifecycle-routes.js';
import { registerOpsRoutes } from './http/ops-routes.js';
import { registerOwnerRoutes } from './http/owner-routes.js';
import { DOCUMENT, DOCUMENT_MAX_BYTES, DOCUMENT_TYPES, PHOTO, PHOTO_MAX_BYTES, PHOTO_MIN_EDGE, PHOTO_SIZES, PHOTO_TYPES } from './media.js';
import { registerRenterRoutes } from './http/renter-routes.js';
import { createListingPort } from './port.js';
import { createServices, type Services } from './services.js';

const built = new WeakMap<AppContext, Services>();

/** Homes: creating them, checking them, keeping them current, and finding them. */
export const listingsModule: KribbModule = {
  name: 'listings',
  register(ctx) {
    const s = createServices(ctx);
    built.set(ctx, s);
    const port = createListingPort(ctx, s.store);
    ctx.bindPort('listings', port);
    ctx.uploads.registerPurpose(PHOTO, { contentTypes: PHOTO_TYPES, maxBytes: PHOTO_MAX_BYTES, bucket: 'public', image: { minLongEdge: PHOTO_MIN_EDGE, sizes: PHOTO_SIZES } });
    ctx.uploads.registerPurpose(DOCUMENT, { contentTypes: DOCUMENT_TYPES, maxBytes: DOCUMENT_MAX_BYTES, bucket: 'private' });
    ctx.events.on('media.ready', { consumer: 'listings.media_ready', queue: 'media' }, async (e) => {
      const { media_id, purpose, status, reason } = e.payload;
      if (purpose === PHOTO) await s.media.photoChecked(media_id, status === 'ready', reason);
      if (purpose === DOCUMENT) await s.documents.scanned(media_id, status === 'ready', reason);
    });
    ctx.events.on('video.discarded', { consumer: 'listings.discard_video', queue: 'media' }, (e) => s.media.discardVideo(e.payload.media_id));
    ctx.events.on('listing.geocode_requested', { consumer: 'listings.locate', queue: 'media' }, (e) => s.drafts.locate(e.payload.listing_id));
    ctx.events.on('verification.updated', { consumer: 'listings.checks', queue: 'verifications' }, async (e) => {
      const { subject_type, subject_id, kind } = e.payload;
      if (subject_type === 'listing') await s.documents.refresh(subject_id);
      else if (kind === 'identity') await s.documents.refreshOwner(subject_id);
    });
    ctx.events.on('mandate.ended', { consumer: 'listings.mandate_ended', queue: 'media' }, (e) => ctx.db.tx((tx) => port.mandateChanged(e.payload.listing_id, tx)));
    ctx.events.on('deal.state_changed', { consumer: 'listings.count_deal', queue: 'media' }, (e) => s.jobs.dealMoved(e.payload.deal_id, e.payload.event));
    ctx.events.on('listing.published', { consumer: 'saved_searches.instant', queue: 'notifications' }, (e) => s.saved.match(e.payload.listing_id));
    ctx.events.on('listing.early_access_ended', { consumer: 'saved_searches.after_early_access', queue: 'notifications' }, (e) => s.saved.match(e.payload.listing_id));
    ctx.queues.schedule('saved_searches.daily', '0 18 * * *', () => s.saved.daily());
    ctx.queues.schedule('listings.freshness', '0 8 * * *', () => s.jobs.freshness());
    ctx.queues.schedule('listings.early_access_release', '*/5 * * * *', () => s.jobs.releaseEarlyAccess());
    ctx.queues.schedule('stats.rollup', '0 * * * *', async () => { await s.jobs.rollup(); await s.review.countOverdue(); });
    ctx.queues.schedule('listings.locate_waiting', '20 * * * *', () => s.drafts.locateWaiting());
  },
  routes(app, ctx) {
    const s = built.get(ctx)!;
    registerOwnerRoutes(app, s);
    registerLifecycleRoutes(app, s);
    registerOpsRoutes(app, s);
    registerRenterRoutes(app, s);
    registerWebhook(app, ctx, {
      path: '/webhooks/video', partner: 'video',
      verify: (raw, headers) => ctx.adapters.video.verifyWebhook(raw, headers),
      keep: (e) => { const d = e.data as VideoEvent; return { media_id: d.mediaId, asset_ref: d.assetRef, duration_s: d.durationS }; },
      handle: (e, tx) => s.media.videoEvent(e, tx),
    });
  },
};

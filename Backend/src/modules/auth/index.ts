import type { AppContext, KribbModule } from '../../context.js';
import { registerAuthRoutes } from './http/auth-routes.js';
import { registerCheckRoutes } from './http/check-routes.js';
import { registerMeRoutes } from './http/me-routes.js';
import { registerStaffRoutes } from './http/staff-routes.js';
import { registerAuthWebhooks } from './http/webhooks.js';
import { LICENCE_DOCUMENT } from './checks.js';
import { PHOTO } from './profiles.js';
import { createServices, type Services } from './services.js';

const built = new WeakMap<AppContext, Services>();

/** Who people are and what has been checked about them, for app users and staff. */
export const authModule: KribbModule = {
  name: 'auth',
  register(ctx) {
    const s = createServices(ctx);
    built.set(ctx, s);
    ctx.bindPort('sessions', s.sessions.port);
    ctx.bindPort('identity', s.accounts.port);
    ctx.bindPort('verification', s.checks.port);
    ctx.uploads.registerPurpose(PHOTO, { contentTypes: ['image/jpeg', 'image/png', 'image/webp'], maxBytes: 5_242_880, bucket: 'public' });
    ctx.uploads.registerPurpose(LICENCE_DOCUMENT, { contentTypes: ['application/pdf', 'image/jpeg', 'image/png'], maxBytes: 10_485_760, bucket: 'private' });
    ctx.events.on('verification.start_queued', { consumer: 'auth.watch_identity_provider', queue: 'verifications' }, (e) => s.checks.watchProvider(e.payload.check_id));
    ctx.events.on('staff.password_reset_requested', { consumer: 'auth.staff_reset_email', queue: 'notifications' }, (e) => s.staff.sendReset(e.id, e.payload.staff_id));
    ctx.queues.schedule('lasrera.expiry', '0 7 * * *', () => s.checks.expire());
    ctx.events.on('media.ready', { consumer: 'auth.media_ready', queue: 'verifications' }, async (e) => {
      const { media_id, purpose, status } = e.payload;
      if (purpose === LICENCE_DOCUMENT) await s.checks.documentScanned(e.audience[0]!, media_id, status === 'ready');
      if (purpose === PHOTO && status === 'ready') await s.profiles.photoReady(e.audience[0]!, media_id);
    });
    ctx.events.on('verification.callback_received', { consumer: 'auth.identity_result', queue: 'verifications' }, async (e) => {
      await s.checks.settleIdentity(e.payload.ref);
      await s.numberChange.settle(e.payload.ref);
    });
    ctx.events.on('security.number_changed', { consumer: 'auth.warn_old_number', queue: 'notifications' }, (e) => s.numberChange.warnOldNumber(e.payload.number_change_id));
  },
  routes(app, ctx) {
    const s = built.get(ctx)!;
    registerAuthRoutes(app, s);
    registerMeRoutes(app, s);
    registerCheckRoutes(app, s);
    registerStaffRoutes(app, s);
    registerAuthWebhooks(app, s);
  },
};

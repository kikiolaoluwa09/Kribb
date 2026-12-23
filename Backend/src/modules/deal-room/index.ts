import type { AppContext, KribbModule } from '../../context.js';
import { registerDealRoutes } from './http/deal-routes.js';
import { registerInspectionRoutes } from './http/inspection-routes.js';
import { registerMandateRoutes } from './http/mandate-routes.js';
import { dealPort, inspectionPort, mandatePort } from './ports.js';
import { createServices, type Services } from './services.js';

const built = new WeakMap<AppContext, Services>();

/** How a home gets an agent, and how a renter goes from a first question to an agreed price. */
export const dealRoomModule: KribbModule = {
  name: 'deal-room',
  register(ctx) {
    const s = createServices(ctx);
    built.set(ctx, s);
    ctx.bindPort('mandates', mandatePort(s));
    ctx.bindPort('inspections', inspectionPort(s));
    ctx.bindPort('deals', dealPort(s));
    ctx.events.on('listing.status_changed', { consumer: 'deals.follow_listing', queue: 'notifications' }, (e) => s.deals.followListing(e.payload.listing_id));
    for (const type of ['entitlement.started', 'entitlement.ended'] as const) {
      ctx.events.on(type, { consumer: `deals.follow_pass_${type.split('.')[1]!}`, queue: 'notifications' }, async (e) => { if (e.payload.user_id) await s.deals.followPass(e.payload.user_id); });
    }
    ctx.queues.schedule('bids.expire', '* * * * *', () => s.bids.expireDue());
    ctx.queues.schedule('bids.expiring_reminder', '*/5 * * * *', () => s.bids.remind());
    ctx.queues.schedule('inspections.lapse', '* * * * *', () => s.inspections.lapseDue());
    ctx.queues.schedule('inspections.reminders', '*/5 * * * *', () => s.inspections.remind());
    ctx.queues.schedule('inspections.complete', '*/15 * * * *', () => s.inspections.completeDue());
    ctx.queues.schedule('mandates.offer_lapse', '*/5 * * * *', () => s.mandates.lapseOffers());
    ctx.queues.schedule('mandates.expire', '10 0 * * *', () => s.mandates.expireMandates());
  },
  routes(app, ctx) {
    const s = built.get(ctx)!;
    registerMandateRoutes(app, s);
    registerDealRoutes(app, s);
    registerInspectionRoutes(app, s);
  },
};

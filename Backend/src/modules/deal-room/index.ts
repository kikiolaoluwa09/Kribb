import type { AppContext, KribbModule } from '../../context.js';
import { registerMandateRoutes } from './http/mandate-routes.js';
import { mandatePort } from './ports.js';
import { createServices, type Services } from './services.js';

const built = new WeakMap<AppContext, Services>();

/** How a home gets an agent, and how a renter goes from a first question to an agreed price. */
export const dealRoomModule: KribbModule = {
  name: 'deal-room',
  register(ctx) {
    const s = createServices(ctx);
    built.set(ctx, s);
    ctx.bindPort('mandates', mandatePort(s));
    ctx.queues.schedule('mandates.offer_lapse', '*/5 * * * *', () => s.mandates.lapseOffers());
    ctx.queues.schedule('mandates.expire', '10 0 * * *', () => s.mandates.expireMandates());
  },
  routes(app, ctx) {
    const s = built.get(ctx)!;
    registerMandateRoutes(app, s);
  },
};

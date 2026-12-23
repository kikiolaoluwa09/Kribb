import type { AppContext, KribbModule } from '../../context.js';
import { registerTermsRoutes } from './http/terms-routes.js';
import { createServices, type Services } from './services.js';

const built = new WeakMap<AppContext, Services>();

/** What a deal costs each person, frozen by version, and who has said yes to it. */
export const termsModule: KribbModule = {
  name: 'terms',
  register(ctx) {
    const s = createServices(ctx);
    built.set(ctx, s);
    ctx.bindPort('terms', s.terms.port);
    ctx.events.on('terms.version_created', { consumer: 'terms.prepare_agreement', queue: 'media' }, (e) => s.agreements.prepare(e.payload.deal_id, e.payload.version));
    ctx.queues.schedule('terms.agreements_waiting', '*/5 * * * *', () => s.agreements.prepareWaiting());
  },
  routes(app, ctx) { registerTermsRoutes(app, built.get(ctx)!); },
};

import type { AppContext, KribbModule } from '../../context.js';
import { registerAuthRoutes } from './http/auth-routes.js';
import { registerAuthWebhooks } from './http/webhooks.js';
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
  },
  routes(app, ctx) {
    const s = built.get(ctx)!;
    registerAuthRoutes(app, s);
    registerAuthWebhooks(app, s);
  },
};

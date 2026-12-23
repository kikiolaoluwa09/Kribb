import type { AppContext, KribbModule } from '../../context.js';
import { registerOpsRoutes } from './http/ops-routes.js';
import { registerPartyRoutes } from './http/party-routes.js';
import { EVIDENCE, EVIDENCE_BYTES, EVIDENCE_TYPES } from './replies.js';
import { createServices, type Services } from './services.js';

const built = new WeakMap<AppContext, Services>();
/** For tests, which run jobs at a chosen moment. Other modules use the port. */
export const caseServices = (ctx: AppContext): Services => built.get(ctx)!;

/** Disputes: money stays held while people send evidence and a named person decides. */
export const casesModule: KribbModule = {
  name: 'cases',
  register(ctx) {
    const s = createServices(ctx);
    built.set(ctx, s);
    ctx.bindPort('cases', s.port);
    ctx.uploads.registerPurpose(EVIDENCE, { contentTypes: EVIDENCE_TYPES, maxBytes: EVIDENCE_BYTES, bucket: 'private' });
    ctx.events.on('security.case_needed', { consumer: 'cases.security', queue: 'scheduled' }, async ({ payload: e }) => {
      await ctx.db.tx((tx) => s.intake.openSecurity(tx, { userId: e.user_id, reason: e.reason, sourceId: e.source_id, by: { type: 'system', job: 'cases.security' } }));
    });
    ctx.queues.schedule('cases.deadlines', '*/15 * * * *', s.deadlines);
  },
  routes(app, ctx) {
    const s = built.get(ctx)!;
    registerPartyRoutes(app, s);
    registerOpsRoutes(app, s);
  },
};

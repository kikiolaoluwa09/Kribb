import type { AppContext, KribbModule } from '../../context.js';
import { registerPaymentRoutes } from './http/payment-routes.js';
import { registerPayoutRoutes } from './http/payout-routes.js';
import { registerReconciliationRoutes } from './http/reconciliation-routes.js';
import { createServices, type Services } from './services.js';

const built = new WeakMap<AppContext, Services>();
/** For tests, which run steps one at a time. Other modules use the ports. */
export const paymentServices = (ctx: AppContext): Services => built.get(ctx)!;

/** Collecting move-in money, holding it per deal, and paying it out or back. */
export const paymentsModule: KribbModule = {
  name: 'payments',
  register(ctx) {
    const s = createServices(ctx);
    built.set(ctx, s);
    ctx.bindPort('payments', s.ports.payments);
    ctx.bindPort('settlement', s.ports.settlement);
    ctx.bindPort('payoutAccounts', s.accounts.port);
    ctx.events.on('partner.event_received', { consumer: 'payments.partner_event', queue: 'webhooks' }, (e) => s.partnerEvents.process(e.payload.event_row_id));
    s.jobs.register();
  },
  async startWorker(ctx) { await built.get(ctx)!.reconciliation.checkAutomaticPayouts(); },
  routes(app, ctx) {
    const s = built.get(ctx)!;
    registerPaymentRoutes(app, s);
    registerPayoutRoutes(app, s);
    registerReconciliationRoutes(app, s);
  },
};

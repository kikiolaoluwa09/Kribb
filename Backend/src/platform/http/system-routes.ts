import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { fail } from '../errors/index.js';
import { toWire, wireMoney } from '../money/index.js';
import type { App } from './app.js';
import { actorOf, uuidParam } from './request.js';

const check = z.enum(['ok', 'down']);
const health = z.object({ status: z.enum(['ok', 'degraded', 'down']), version: z.string(), checks: z.object({ db: check, redis: check, partner: check }) });
const systemStatus = z.enum(['ok', 'degraded', 'payments_paused', 'maintenance', 'read_only']);
const publicConfig = z.object({
  flags: z.record(z.string(), z.boolean()),
  prices: z.array(z.object({ product: z.string(), family: z.string(), options: z.array(z.object({ length_days: z.int(), price: wireMoney })), limits: z.record(z.string(), z.int().nullable()) })),
  limits: z.object({ min_photos: z.int(), offer_floor_bps: z.int(), pay_by_hours: z.int(), early_access_hours: z.int() }),
  listing_features: z.array(z.object({ code: z.string(), label: z.string() })),
  terms_versions: z.object({ terms: z.string(), privacy: z.string() }),
  min_app_version: z.string(),
  system: z.object({ status: systemStatus, until: z.iso.datetime().nullable() }),
  degraded_features: z.array(z.string()),
});
const lastEvent = z.object({ 'last-event-id': z.string().regex(/^\d{1,18}$/).optional() });
const stream = { 200: z.string().describe('text/event-stream. Each event has an id to send back as Last-Event-ID.') };
const everyRole = { roles: ['renter', 'landlord', 'agent'] } as const;

const answers = async (work: Promise<unknown>): Promise<'ok' | 'down'> => {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'down'>((r) => { timer = setTimeout(() => r('down'), 2_000); });
  return Promise.race([work.then(() => 'ok' as const, () => 'down' as const), late]).finally(() => clearTimeout(timer));
};

/** What stops working when a provider's circuit is open, so the app can say so. */
const FEATURES = { payment: 'payments', sms: 'sms', identity: 'identity_checks', voice: 'calls', maps: 'maps', video: 'video_upload', scanner: 'uploads' } as const;

export const registerSystemRoutes = (app: App, ctx: AppContext): void => {
  app.get('/v1/health', { config: { access: 'public' }, schema: { response: { 200: health, 503: health } } }, async (_req, reply) => {
    const [db, redis] = await Promise.all([answers(ctx.db.primary.execute(sql`SELECT 1`)), answers(ctx.redis.ping())]);
    const partner = ctx.adapterRegistry.breaker('payment').isOpen() ? 'down' as const : 'ok' as const;
    const down = db === 'down' || redis === 'down';
    return reply.status(down ? 503 : 200).send({ status: down ? 'down' : partner === 'down' ? 'degraded' : 'ok', version: ctx.env.APP_VERSION, checks: { db, redis, partner } });
  });

  app.get('/v1/config', { config: { access: 'public' }, schema: { response: { 200: publicConfig } } }, async () => {
    const now = ctx.clock.now();
    const get = <K extends Parameters<typeof ctx.config.getConfig>[0]>(key: K) => ctx.config.getConfig(key, now);
    const [flags, plans, min_photos, offer_floor_bps, pay_by_hours, early_access_hours, terms_versions, min_app_version, listing_features, system] = await Promise.all([
      get('app.flags'), get('plans.catalogue'), get('listing.min_photos'), get('deal.offer_floor_bps'), get('deal.pay_by_hours'),
      get('listing.early_access_hours'), get('app.legal_versions'), get('app.min_version'), get('listing.features'), ctx.systemState(),
    ]);
    return {
      flags,
      prices: plans.filter((p) => p.enabled).map((p) => ({ product: p.code, family: p.family, options: (p.prices ?? []).map((o) => ({ length_days: o.length_days, price: toWire(o.amount) })), limits: { ...p.limits } })),
      limits: { min_photos, offer_floor_bps, pay_by_hours, early_access_hours },
      listing_features, terms_versions, min_app_version,
      system: { status: system.status, until: system.until?.toISOString() ?? null },
      degraded_features: (Object.keys(FEATURES) as (keyof typeof FEATURES)[]).filter((n) => ctx.adapterRegistry.breaker(n).isOpen()).map((n) => FEATURES[n]),
    };
  });

  app.get('/v1/openapi.json', { config: { access: 'public' }, schema: { response: { 200: z.record(z.string(), z.unknown()) } } }, async () => app.swagger() as unknown as Record<string, unknown>);

  app.get('/v1/stream', { config: { access: everyRole }, schema: { headers: lastEvent, response: stream } }, async (req, reply) => {
    const user = actorOf(req);
    if (user.type !== 'user') throw fail('ROLE_NOT_ALLOWED');
    reply.hijack();
    await ctx.sse.stream(reply.raw, { user, lastEventId: req.headers['last-event-id'], requestId: req.id });
  });

  app.get('/v1/deals/:id/stream', { config: { access: everyRole }, schema: { params: uuidParam, headers: lastEvent, response: stream } }, async (req, reply) => {
    const user = actorOf(req);
    if (user.type !== 'user') throw fail('ROLE_NOT_ALLOWED');
    if (!(await ctx.sse.dealRole(req.params.id, user))) throw fail('NOT_A_PARTY');
    reply.hijack();
    await ctx.sse.stream(reply.raw, { user, dealId: req.params.id, lastEventId: req.headers['last-event-id'], requestId: req.id });
  });
};

import { z } from 'zod';
import type { App } from '../../../platform/http/app.js';
import { idempotent, uuidParam } from '../../../platform/http/request.js';
import type { Tx, Uuid } from '../../../contracts/index.js';
import type { Services } from '../services.js';
import type { Listing, User } from '../store.js';
import { empty, landlord, manager, userOf } from './common.js';
import { day, listingState, toState } from './views.js';

const PERIODS = { '7d': 7, '30d': 30, '90d': 90 } as const;
const counts = { views: z.int(), saves: z.int(), enquiries: z.int(), offers: z.int() };

/** Keeping a listing current, and how it is doing. */
export const registerLifecycleRoutes = (app: App, s: Services): void => {
  const { ctx, store, drafts, jobs } = s;
  const action = (path: string, access: typeof landlord | typeof manager, summary: string, work: (tx: Tx, actor: User, id: Uuid) => Promise<Listing>) =>
    app.post(path, { config: { access, idempotent: true }, schema: { summary, params: uuidParam, body: empty, response: { 200: listingState } } }, async (req, reply) => {
      const actor = userOf(req);
      return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 200, body: toState(await work(tx, actor, req.params.id)) }));
    });
  action('/v1/listings/:id/confirm-availability', manager, 'Say the home is still available', drafts.confirmAvailability);
  action('/v1/listings/:id/pause', landlord, 'Hide a live home for now', drafts.pause);
  action('/v1/listings/:id/resume', landlord, 'Put a paused home back, if the plan has room', drafts.resume);

  app.post('/v1/listings/:id/edits/:editId/undo', {
    config: { access: { roles: ['agent'] }, idempotent: true },
    schema: { summary: 'Undo my own latest change to a field', description: 'Refused if anyone has edited that field since.', params: uuidParam.extend({ editId: z.uuid() }), body: empty, response: { 200: listingState } },
  }, async (req, reply) => {
    const actor = userOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 200, body: toState(await drafts.undo(tx, actor, req.params.id, req.params.editId)) }));
  });
  app.get('/v1/listings/:id/stats', {
    config: { access: manager },
    schema: { summary: 'Views, saves, enquiries and offers', description: 'Counted hourly. A renter counts once a day as a view.', params: uuidParam, querystring: z.strictObject({ period: z.enum(['7d', '30d', '90d']).default('30d') }), response: { 200: z.object({ from: day, totals: z.object(counts), days: z.array(z.object({ day, ...counts, boosted: z.boolean() })) }) } },
  }, async (req) => {
    const row = await store.get(req.params.id);
    await store.authorize(userOf(req), row, 'listing.manage');
    return jobs.stats(row.id, PERIODS[req.query.period]);
  });
};

import { z } from 'zod';
import type { Tx, Uuid } from '../../../contracts/index.js';
import type { App } from '../../../platform/http/app.js';
import { encodeCursor, pageOf, pageQuery, toPage } from '../../../platform/http/pagination.js';
import { idempotent, uuidParam } from '../../../platform/http/request.js';
import { deadline } from '../../../platform/time/index.js';
import { APPLICATION_STATUSES, type Application, type OfferTerms } from '../mandates.js';
import type { Mandate, User } from '../room.js';
import type { Services } from '../services.js';
import { agent, day, empty, homeBrief, homesOf, host, landlord, nameOf, reason, toHome, userOf, when } from './common.js';

const scope = z.array(z.enum(['photos', 'description', 'features'])).max(3).describe('What the agent may change on the listing. May be empty');
const offerBody = z.strictObject({ ends_on: day.optional().describe('The last day. Three months from today if left out'), edit_scope: scope });
const status = z.enum(APPLICATION_STATUSES);
const terms = z.object({
  type: z.literal('non_exclusive'), starts_on: day, ends_on: day, commission_bps: z.int().describe('1000 is 10%'), commission_payer: z.enum(['renter', 'landlord']), edit_scope: scope,
  expires: z.object({ at: when, display_lagos: z.string() }).nullable().describe('When the offer lapses'),
}).meta({ id: 'MandateOffer' });
const applicationState = z.object({ id: z.uuid(), listing_id: z.uuid(), status, offer: terms.nullable() }).meta({ id: 'MandateApplicationState' });
const applicant = applicationState.extend({
  pitch: z.string().nullable().describe('Null when you invited them'), created_at: when,
  agent: z.object({ id: z.uuid(), first_name: z.string().nullable(), last_name: z.string().nullable(), verified_agent: z.boolean(), rating: z.object({ average: z.number().nullable(), count: z.int() }) }),
}).meta({ id: 'MandateApplicant' });
const mandateState = z.object({
  id: z.uuid(), listing_id: z.uuid(), agent_id: z.uuid(), status: z.enum(['active', 'ended', 'expired']), starts_on: day, ends_on: day, commission_bps: z.int(), commission_payer: z.enum(['renter', 'landlord']), edit_scope: scope,
}).meta({ id: 'Mandate' });
const ownApplication = applicationState.extend({ home: homeBrief.nullable(), pitch: z.string().nullable(), created_at: when });

export const registerMandateRoutes = (app: App, s: Services): void => {
  const { ctx, mandates, room } = s;
  const toState = async (r: Application): Promise<z.infer<typeof applicationState>> => {
    const t = r.offerTerms as OfferTerms | null;
    return {
      id: r.id, listing_id: r.listingId, status: await mandates.effectiveStatus(r),
      offer: t && { type: 'non_exclusive', starts_on: t.starts_on, ends_on: t.ends_on, commission_bps: t.commission_bps, commission_payer: t.commission_payer, edit_scope: t.edit_scope, expires: r.status === 'offered' && r.offerExpiresAt ? deadline(r.offerExpiresAt) : null },
    };
  };
  const toMandate = (r: Mandate): z.infer<typeof mandateState> => ({
    id: r.id, listing_id: r.listingId, agent_id: r.agentId, status: r.status === 'active' && !room.inForce(r) ? 'expired' : (r.status as 'active'), starts_on: r.startsOn, ends_on: r.endsOn, commission_bps: r.commissionBps, commission_payer: r.commissionPayer as 'renter', edit_scope: r.editScope as OfferTerms['edit_scope'],
  });

  app.post('/v1/listings/:id/mandate/invite', {
    config: { access: landlord, idempotent: true },
    schema: { summary: 'Offer my home to an agent I choose', description: 'Commission comes from Kribb’s current rates. The agent has 48 hours to answer.', params: uuidParam, body: offerBody.extend({ agent_id: z.uuid() }), response: { 201: applicationState } },
  }, async (req, reply) => {
    const actor = userOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 201, body: await toState(await mandates.invite(tx, actor, req.params.id, req.body)) }));
  });
  app.post('/v1/listings/:id/let-myself', {
    config: { access: landlord, idempotent: true },
    schema: { summary: 'Show my home myself, without an agent', params: uuidParam, body: empty, response: { 200: z.object({ id: z.uuid(), live: z.boolean() }) } },
  }, async (req, reply) => {
    const actor = userOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 200, body: await mandates.letMyself(tx, actor, req.params.id) }));
  });
  app.post('/v1/listings/:id/applications', {
    config: { access: agent, idempotent: true },
    schema: { summary: 'Ask to be a home’s agent', description: 'Needs the Verified agent badge. One for each home. Contact details in the pitch are hidden.', params: uuidParam, body: z.strictObject({ pitch: z.string().trim().min(30).max(500) }), response: { 201: applicationState } },
  }, async (req, reply) => {
    const actor = userOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 201, body: await toState(await mandates.apply(tx, actor, req.params.id, req.body.pitch)) }));
  });
  app.get('/v1/listings/:id/applications', { config: { access: landlord }, schema: { summary: 'Agents who asked for my home', params: uuidParam, response: { 200: z.object({ data: z.array(applicant) }) } } }, async (req) => {
    const rows = await mandates.applications(userOf(req), req.params.id);
    const now = ctx.clock.now();
    return {
      data: await Promise.all(rows.map(async (r): Promise<z.infer<typeof applicant>> => {
        const [who, verified, rating] = await Promise.all([ctx.ports.identity.getUser(r.agentId), ctx.ports.verification.isVerifiedAgent(r.agentId, now), ctx.ports.reviews.summary(r.agentId)]);
        return { ...(await toState(r)), pitch: r.pitch || null, created_at: r.createdAt!.toISOString(), agent: { id: r.agentId, first_name: who?.firstName ?? null, last_name: who?.lastName ?? null, verified_agent: verified, rating: { average: rating.average, count: rating.count } } };
      })),
    };
  });
  app.get('/v1/mandates/open', {
    config: { access: agent },
    schema: { summary: 'Homes looking for an agent', description: 'Homes in my areas come first, then the newest. No address.', querystring: pageQuery(['nearest']), response: { 200: pageOf(z.object({ home: homeBrief, in_my_areas: z.boolean(), other_applicants: z.int(), my_application: status.nullable() })) } },
  }, async (req) => {
    const { limit } = req.query;
    const rows = await mandates.openHomes(userOf(req), req.query);
    return toPage(rows, limit, 'nearest', (r) => [`${r.home.inArea ? 1 : 0}|${r.home.createdAt.toISOString()}`, r.home.id], (r) => ({ home: toHome(r.home), in_my_areas: r.home.inArea, other_applicants: r.others, my_application: r.mine }));
  });

  const byOwner = (path: string, summary: string, work: (tx: Tx, actor: User, id: Uuid) => Promise<Application>) => app.post(path, { config: { access: landlord, idempotent: true }, schema: { summary, params: uuidParam, body: empty, response: { 200: applicationState } } }, async (req, reply) => {
    const actor = userOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 200, body: await toState(await work(tx, actor, req.params.id)) }));
  });
  byOwner('/v1/applications/:id/shortlist', 'Shortlist an agent', mandates.shortlist);
  app.post('/v1/applications/:id/appoint', {
    config: { access: landlord, idempotent: true },
    schema: { summary: 'Offer an applicant the mandate', description: 'They have 48 hours to accept.', params: uuidParam, body: offerBody, response: { 200: applicationState } },
  }, async (req, reply) => {
    const actor = userOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 200, body: await toState(await mandates.appoint(tx, actor, req.params.id, req.body)) }));
  });
  app.post('/v1/applications/:id/withdraw', { config: { access: agent, idempotent: true }, schema: { summary: 'Take my application back', params: uuidParam, body: empty, response: { 200: applicationState } } }, async (req, reply) => {
    const actor = userOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 200, body: await toState(await mandates.withdraw(tx, actor, req.params.id)) }));
  });
  app.post('/v1/applications/:id/accept', {
    config: { access: agent, idempotent: true },
    schema: { summary: 'Accept the mandate', description: 'Needs the Verified agent badge again. The home goes live if it was approved and waiting for an agent.', params: uuidParam, body: empty, response: { 200: z.object({ application: applicationState, mandate: mandateState, live: z.boolean() }) } },
  }, async (req, reply) => {
    const actor = userOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => {
      const r = await mandates.accept(tx, actor, req.params.id);
      return { status: 200, body: { application: await toState(r.application), mandate: toMandate(r.mandate), live: r.live } };
    });
  });
  app.post('/v1/applications/:id/decline', { config: { access: agent, idempotent: true }, schema: { summary: 'Turn the mandate down', params: uuidParam, body: z.strictObject({ reason: reason.optional() }), response: { 200: applicationState } } }, async (req, reply) => {
    const actor = userOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 200, body: await toState(await mandates.decline(tx, actor, req.params.id, req.body.reason)) }));
  });

  app.get('/v1/me/mandates', {
    config: { access: host },
    schema: {
      summary: 'My mandates', querystring: pageQuery(['ends_on']),
      response: { 200: pageOf(mandateState.extend({ home: homeBrief.nullable(), agent_first_name: z.string().nullable() })).extend({ applications: z.array(ownApplication).describe('For an agent, on the first page: applications and offers that didn’t become a mandate') }) },
    },
  }, async (req) => {
    const actor = userOf(req);
    const [rows, apps] = await Promise.all([mandates.list(actor, req.query), req.query.cursor ? [] : mandates.ownApplications(actor)]);
    const homes = await homesOf(ctx, [...rows, ...apps].map((r) => r.listingId));
    const home = (id: Uuid) => { const l = homes.get(id); return l ? toHome(l) : null; };
    const shown = rows.slice(0, req.query.limit);
    const last = shown.at(-1);
    return {
      data: await Promise.all(shown.map(async (r) => ({ ...toMandate(r), home: home(r.listingId), agent_first_name: await nameOf(ctx, r.agentId) }))),
      next_cursor: rows.length > shown.length && last ? encodeCursor('ends_on', last.endsOn, last.id) : null,
      applications: await Promise.all(apps.map(async (r) => ({ ...(await toState(r)), home: home(r.listingId), pitch: r.pitch || null, created_at: r.createdAt!.toISOString() }))),
    };
  });
  app.post('/v1/mandates/:id/extend', { config: { access: landlord, idempotent: true }, schema: { summary: 'Give the agent longer', params: uuidParam, body: z.strictObject({ ends_on: day }), response: { 200: mandateState } } }, async (req, reply) => {
    const actor = userOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 200, body: toMandate(await mandates.extend(tx, actor, req.params.id, req.body.ends_on)) }));
  });
  app.post('/v1/mandates/:id/end', {
    config: { access: landlord, idempotent: true },
    schema: { summary: 'End a mandate now', description: 'The agent leaves my deals at once, except those where they have already hosted a visit. There they stay and still earn their commission.', params: uuidParam, body: z.strictObject({ reason: reason.optional() }), response: { 200: mandateState } },
  }, async (req, reply) => {
    const actor = userOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 200, body: toMandate(await mandates.end(tx, actor, req.params.id, req.body.reason)) }));
  });
};

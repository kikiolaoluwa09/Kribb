import { z } from 'zod';
import type { Tx, Uuid } from '../../../contracts/index.js';
import type { App } from '../../../platform/http/app.js';
import { idempotent, uuidParam } from '../../../platform/http/request.js';
import { deadline } from '../../../platform/time/index.js';
import { toIcs } from '../ics.js';
import type { Deal, User } from '../room.js';
import type { Services } from '../services.js';
import { VISIT_STATUSES, type Visit } from '../status.js';
import { agent, day, empty, everyRole, homeBrief, homesOf, host, nameOf, reason, renter, toHome, userOf, when } from './common.js';
import { toVisit, visitView } from './deal-view.js';

const moment = z.object({ at: when, display_lagos: z.string() });
const slots = z.object({ data: z.array(moment) });
const visitState = z.object({ id: z.uuid(), deal_id: z.uuid(), status: z.enum(VISIT_STATUSES), starts: moment, reply_by: moment.nullable() }).meta({ id: 'InspectionState' });
const toState = (r: Visit): z.infer<typeof visitState> => ({ id: r.id, deal_id: r.dealId, status: r.status as 'requested', starts: deadline(r.startsAt), reply_by: r.replyBy ? deadline(r.replyBy) : null });
const start = z.strictObject({ starts_at: when.describe('One of the free times') });
const agendaItem = visitView.extend({
  deal_id: z.uuid(), home: homeBrief.nullable(), address_line: z.string().nullable(), renter: z.object({ id: z.uuid(), first_name: z.string().nullable() }), priority: z.boolean().describe('This renter has a Priority pass'),
}).meta({ id: 'AgendaItem' });
const CALENDAR = { requested: 'TENTATIVE', suggested: 'TENTATIVE', confirmed: 'CONFIRMED', completed: 'CONFIRMED', no_show: 'CONFIRMED', declined: 'CANCELLED', cancelled: 'CANCELLED', lapsed: 'CANCELLED' } as const;

export const registerInspectionRoutes = (app: App, s: Services): void => {
  const { ctx, room, inspections } = s;

  app.get('/v1/homes/:id/inspection-slots', {
    config: { access: renter }, schema: { summary: 'Free times to see a home', description: 'The next seven days, or up to 31 days at a time. Visits are free.', params: uuidParam, querystring: z.strictObject({ from: day.optional(), to: day.optional() }), response: { 200: slots } },
  }, async (req) => ({ data: (await inspections.slots(userOf(req), req.params.id, req.query.from, req.query.to)).map(deadline) }));
  app.post('/v1/deals/:id/inspections', {
    config: { access: renter, idempotent: true }, schema: { summary: 'Ask to see the home', params: uuidParam, body: start, response: { 201: visitState } },
  }, async (req, reply) => {
    const actor = userOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 201, body: toState(await inspections.request(tx, actor, req.params.id, new Date(req.body.starts_at))) }));
  });

  const action = <B extends z.ZodType>(name: string, access: typeof renter | typeof host | typeof everyRole, summary: string, body: B, work: (tx: Tx, actor: User, id: Uuid, body: z.output<B>) => Promise<Visit>) =>
    app.post(`/v1/inspections/:id/${name}`, { config: { access, idempotent: true }, schema: { summary, params: uuidParam, body, response: { 200: visitState } } }, async (req, reply) => {
      const actor = userOf(req);
      return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 200, body: toState(await work(tx, actor, req.params.id, req.body as z.output<B>)) }));
    });
  action('confirm', host, 'Confirm a visit', empty, inspections.confirm);
  action('decline', host, 'Decline a visit', z.strictObject({ reason: reason.optional() }), (tx, a, id, b) => inspections.decline(tx, a, id, b.reason));
  action('suggest', host, 'Suggest other times, up to three rounds', z.strictObject({ starts_at: z.array(when).min(1).max(3) }), (tx, a, id, b) => inspections.suggest(tx, a, id, b.starts_at.map((x) => new Date(x))));
  action('accept-suggestion', renter, 'Take one of the suggested times', start, (tx, a, id, b) => inspections.acceptSuggestion(tx, a, id, new Date(b.starts_at)));
  action('reschedule', everyRole, 'Move a visit. It has to be confirmed again', start, (tx, a, id, b) => inspections.reschedule(tx, a, id, new Date(b.starts_at)));
  action('cancel', everyRole, 'Cancel a visit', empty, inspections.cancel);
  action('no-show', everyRole, 'Say the other side didn’t come', empty, inspections.noShow);

  app.get('/v1/inspections/:id/calendar.ics', {
    config: { access: everyRole }, schema: { summary: 'The visit as a calendar file', description: 'Has the address only for someone who may see it now.', params: uuidParam, response: { 200: z.string().describe('text/calendar') } },
  }, async (req, reply) => {
    const actor = userOf(req);
    const { visit, deal } = await inspections.get(actor, req.params.id);
    const [homes, place, now] = await Promise.all([homesOf(ctx, [deal.listingId]), room.exactPlace(deal, actor.id), s.status.visit(visit)]);
    const home = homes.get(deal.listingId);
    return reply.header('content-type', 'text/calendar; charset=utf-8').header('cache-control', 'no-store').header('content-disposition', 'attachment; filename="inspection.ics"').send(toIcs({
      id: visit.id, status: CALENDAR[now], startsAt: visit.startsAt, endsAt: visit.endsAt, title: `Kribb inspection: ${home?.title ?? 'home'}`,
      location: place ? `${place.addressLine}, ${home?.areaName ?? 'Lagos'}` : `${home?.areaName ?? 'Lagos'} (exact address in Kribb once confirmed)`, note: `Deal ${deal.reference}. Visits on Kribb are free.`,
    }, ctx.clock.now()));
  });

  app.get('/v1/me/agenda', {
    config: { access: host }, schema: { summary: 'My visits on a day, and requests waiting for me', description: 'Renters with a Priority pass come first among the requests.', querystring: z.strictObject({ date: day.optional() }), response: { 200: z.object({ date: day, visits: z.array(agendaItem), requests: z.array(agendaItem) }) } },
  }, async (req, reply) => {
    const actor = userOf(req);
    const date = req.query.date ?? room.today();
    const r = await inspections.agenda(actor, date);
    const homes = await homesOf(ctx, [...r.visits, ...r.requests].map((x) => x.deal.listingId));
    const item = async (x: { visit: Visit; deal: Deal; priority: boolean }): Promise<z.infer<typeof agendaItem>> => {
      const home = homes.get(x.deal.listingId);
      const place = await room.exactPlace(x.deal, actor.id);
      return { ...(await toVisit(s, actor, x.visit)), deal_id: x.deal.id, home: home ? toHome(home) : null, address_line: place?.addressLine ?? null, renter: { id: x.deal.renterId, first_name: await nameOf(ctx, x.deal.renterId) }, priority: x.priority };
    };
    reply.header('cache-control', 'no-store');
    return { date, visits: await Promise.all(r.visits.map(item)), requests: await Promise.all(r.requests.map(item)) };
  });
  app.get('/v1/me/free-times', {
    config: { access: agent }, schema: { summary: 'My free times closest to a moment', querystring: z.strictObject({ near: when.optional() }), response: { 200: slots } },
  }, async (req) => ({ data: (await inspections.freeTimes(userOf(req), req.query.near ? new Date(req.query.near) : undefined)).map(deadline) }));
};

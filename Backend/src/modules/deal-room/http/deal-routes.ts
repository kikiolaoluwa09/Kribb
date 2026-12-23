import { z } from 'zod';
import { TERMINAL, stageFor, statusView } from '../../../domain/deal/states.js';
import type { DealStatus } from '../../../contracts/index.js';
import type { App } from '../../../platform/http/app.js';
import { pageOf, pageQuery, encodeCursor, toPage } from '../../../platform/http/pagination.js';
import { idempotent, optionalIfMatch, uuidParam } from '../../../platform/http/request.js';
import type { Message } from '../deals.js';
import type { Services } from '../services.js';
import { empty, everyRole, homesOf, nameOf, reason, renter, toHome, userOf, when } from './common.js';
import { dealCard, dealPage, dealState, toDealPage, toDealState } from './deal-view.js';

const text = z.string().trim().min(1).max(2_000);
const messageView = z.object({
  id: z.uuid(), kind: z.enum(['text', 'system', 'bid', 'inspection', 'payment', 'case']), sender_id: z.uuid().nullable(), text: z.string().nullable(), contacts_hidden: z.boolean().describe('Phone or bank details were typed, and are hidden until payment is confirmed'),
  payload: z.record(z.string(), z.unknown()).nullable(), sent_at: when,
}).meta({ id: 'DealMessage' });
/** The original of a masked message is not a field here, so no route can return it. */
export const toMessage = (m: Message): z.infer<typeof messageView> => ({ id: m.id, kind: m.kind as 'text', sender_id: m.senderId, text: m.body, contacts_hidden: m.masked, payload: (m.payload ?? null) as Record<string, unknown> | null, sent_at: m.createdAt.toISOString() });

const opening = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('question'), message: text }),
]);

export const registerDealRoutes = (app: App, s: Services): void => {
  const { ctx, room, deals } = s;

  app.post('/v1/homes/:id/deals', {
    config: { access: renter, idempotent: true },
    schema: { summary: 'Start on a home with a question, a visit request or an offer', params: uuidParam, body: opening, response: { 201: dealState } },
  }, async (req, reply) => {
    const actor = userOf(req);
    const b = req.body;
    return idempotent(ctx.idempotency, req, reply, async (tx) => {
      const deal = await deals.open(tx, actor, req.params.id, 'question_asked');
      await deals.write(tx, deal, actor.id, b.message);
      return { status: 201, body: toDealState(await room.get(deal.id, tx)) };
    });
  });

  app.get('/v1/me/deals', {
    config: { access: everyRole, allowSuspended: true },
    schema: { summary: 'My deals', description: 'Landlords and agents see renters with a Priority pass first.', querystring: pageQuery(['newest']).extend({ state: z.enum(['active', 'completed']).default('active') }), response: { 200: pageOf(dealCard) } },
  }, async (req) => {
    const actor = userOf(req);
    const rows = await deals.list(actor, req.session!.accountStatus, req.query);
    const shown = rows.slice(0, req.query.limit);
    const homes = await homesOf(ctx, shown.map((r) => r.deal.listingId));
    const last = shown.at(-1);
    return {
      data: await Promise.all(shown.map(async ({ deal, priority, activity }) => {
        const home = homes.get(deal.listingId);
        const status = deal.status as DealStatus;
        return {
          ...toDealState(deal), stage: stageFor(status), ...statusView(status, actor.role, { moveInOn: deal.moveInOn }), ...(deal.heldForReportAt ? { next_action: null } : {}), home: home ? toHome(home) : null,
          renter: { id: deal.renterId, first_name: await nameOf(ctx, deal.renterId) }, ...(actor.role === 'renter' ? {} : { priority }), paused_for_checks: deal.heldForReportAt !== null, last_activity_at: activity.toISOString(),
        };
      })),
      next_cursor: rows.length > shown.length && last ? encodeCursor('newest', `${last.priority ? 1 : 0}|${last.activity.toISOString()}`, last.deal.id) : null,
    };
  });
  app.get('/v1/deals/:id', {
    config: { access: everyRole, allowSuspended: true }, schema: { summary: 'One deal, as I may see it', params: uuidParam, response: { 200: dealPage } },
  }, async (req, reply) => {
    const actor = userOf(req);
    const deal = await room.get(req.params.id);
    await room.authorize(actor, 'deal.view', deal, { accountStatus: req.session!.accountStatus, open: !TERMINAL.has(deal.status as DealStatus) });
    reply.header('cache-control', 'no-store');
    return toDealPage(s, actor, deal);
  });

  app.get('/v1/deals/:id/messages', {
    config: { access: everyRole, allowSuspended: true }, schema: { summary: 'The chat, newest first', description: 'Readable for 90 days after a deal closes without payment.', params: uuidParam, querystring: pageQuery(['newest']), response: { 200: pageOf(messageView) } },
  }, async (req) => {
    const { rows } = await deals.messages(userOf(req), req.params.id, req.session!.accountStatus, req.query);
    return toPage(rows, req.query.limit, 'newest', (m) => [m.createdAt.toISOString(), m.id], toMessage);
  });
  app.post('/v1/deals/:id/messages', {
    config: { access: everyRole, idempotent: true, rateLimit: 'messages' },
    schema: { summary: 'Write to everyone in the deal', description: 'Phone numbers and bank details are hidden until payment is confirmed.', params: uuidParam, body: z.strictObject({ text }), response: { 201: messageView } },
  }, async (req, reply) => {
    const actor = userOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 201, body: toMessage(await deals.send(tx, actor, req.params.id, req.body.text)) }));
  });

  app.post('/v1/deals/:id/proceed', {
    config: { access: renter, idempotent: true }, schema: { summary: 'Go ahead after seeing the home', description: 'Send If-Match to be refused if the deal has moved on.', params: uuidParam, body: empty, response: { 200: dealState } },
  }, async (req, reply) => {
    const actor = userOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 200, body: toDealState(await deals.proceed(tx, actor, req.params.id, optionalIfMatch(req))) }));
  });
  app.post('/v1/deals/:id/pass', {
    config: { access: renter, idempotent: true }, schema: { summary: 'Pass on this home', description: 'Any visit is cancelled and any offer closed. The reason goes to Kribb, not to the landlord.', params: uuidParam, body: z.strictObject({ reason: reason.optional() }), response: { 200: dealState } },
  }, async (req, reply) => {
    const actor = userOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 200, body: toDealState(await deals.pass(tx, actor, req.params.id, req.body.reason, optionalIfMatch(req))) }));
  });
};

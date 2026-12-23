import { z } from 'zod';
import type { App } from '../../../platform/http/app.js';
import { pageOf, pageQuery, toPage } from '../../../platform/http/pagination.js';
import { idempotent, uuidParam } from '../../../platform/http/request.js';
import { toWire, wireMoney } from '../../../platform/money/index.js';
import { QUEUES } from '../desk.js';
import type { Services } from '../services.js';
import { createViews, decisionState, opsState, outcomeView, staffOf, staffView, toDecisionState, toOpsState } from './views.js';

const team = { staff: ['case_reviewer', 'case_lead'] } as const;
const lead = { staff: ['case_lead'] } as const;
const reason = z.string().trim().min(1).max(4_000);
const queueItem = opsState.extend({ held: wireMoney, priority: z.boolean(), overdue: z.boolean(), awaiting_approval: z.boolean() });

export const registerOpsRoutes = (app: App, s: Services): void => {
  const { ctx, store, desk, decisions } = s;
  const views = createViews(s);
  app.get('/v1/ops/cases', {
    config: { access: team },
    schema: { summary: 'Cases to work on, soonest deadline first', description: 'Landlord Pro cases come first. That changes the order and nothing else. `held_total` is what the partner holds for every case in this queue.', querystring: pageQuery(['deadline']).extend({ queue: z.enum(QUEUES).default('all') }), response: { 200: pageOf(queueItem).extend({ held_total: wireMoney }) } },
  }, async (req, reply) => {
    const { rows, total } = await desk.queue(staffOf(req), req.query);
    reply.header('cache-control', 'no-store');
    return {
      ...toPage(rows, req.query.limit, 'deadline', (x) => [x.order, x.row.id], ({ row, held, approval }): z.infer<typeof queueItem> => ({ ...toOpsState(row), held: toWire(held), priority: row.priority, overdue: row.clockPausedAt === null && row.decideBy! < ctx.clock.now(), awaiting_approval: approval })),
      held_total: toWire(total),
    };
  });
  app.get('/v1/ops/cases/:id', {
    config: { access: team }, schema: { summary: 'Everything needed to decide a case', description: 'Opening it is recorded, with the files shown. `cannot_decide_because` says why the decision action is off for you.', params: uuidParam, response: { 200: staffView } },
  }, async (req, reply) => {
    const actor = staffOf(req);
    const row = await store.get(req.params.id);
    await store.authorizeStaff(actor, 'case.view', row, { ip: req.ip });
    reply.header('cache-control', 'no-store');
    return views.staff(actor, row, req.ip);
  });
  app.post('/v1/ops/cases/:id/assign', {
    config: { access: lead, idempotent: true }, schema: { summary: 'Give a case to a reviewer', params: uuidParam, body: z.strictObject({ staff_id: z.uuid() }), response: { 200: opsState } },
  }, async (req, reply) => {
    const actor = staffOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 200, body: toOpsState(await desk.assign(tx, actor, req.params.id, req.body.staff_id)) }));
  });
  app.post('/v1/ops/cases/:id/evidence-requests', {
    config: { access: team, idempotent: true },
    schema: { summary: 'Ask one person for something', description: 'The decision clock stops until they answer or the time runs out.', params: uuidParam, body: z.strictObject({ user_id: z.uuid(), what: z.string().trim().min(1).max(1_000), working_days: z.int().min(1).max(3) }), response: { 201: opsState.extend({ request_id: z.uuid() }) } },
  }, async (req, reply) => {
    const [actor, b] = [staffOf(req), req.body];
    return idempotent(ctx.idempotency, req, reply, async (tx) => { const { row, request } = await desk.askForEvidence(tx, actor, req.params.id, { userId: b.user_id, what: b.what, workingDays: b.working_days }); return { status: 201, body: { ...toOpsState(row), request_id: request.id } }; });
  });
  app.post('/v1/ops/cases/:id/messages', {
    config: { access: team, idempotent: true }, schema: { summary: 'Write to everyone in a case', params: uuidParam, body: z.strictObject({ body: reason }), response: { 201: opsState } },
  }, async (req, reply) => {
    const actor = staffOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 201, body: toOpsState(await desk.message(tx, actor, req.params.id, req.body.body)) }));
  });
  app.post('/v1/ops/cases/:id/decision', {
    config: { access: team, idempotent: true },
    schema: { summary: 'Decide a case, or its review', description: 'Everyone in the case reads the reason once the decision is final. Above ₦5,000,000, or for a release that one side hasn’t confirmed, a second person has to approve first, and until then no money moves. There is no amount to send: a refund is for all of it, and a release follows the agreed terms.', params: uuidParam, body: z.strictObject({ outcome: outcomeView, reason }), response: { 200: decisionState } },
  }, async (req, reply) => {
    const actor = staffOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 200, body: toDecisionState(await decisions.decide(tx, actor, req.params.id, req.body)) }));
  });
  app.post('/v1/ops/cases/:id/close', {
    config: { access: team, idempotent: true },
    schema: { summary: 'Close a case that needs no decision', description: 'A security case, or one the system opened that has sorted itself out. `restore_sign_in` lets a locked account sign in again.', params: uuidParam, body: z.strictObject({ reason, restore_sign_in: z.boolean().default(false) }), response: { 200: opsState } },
  }, async (req, reply) => {
    const actor = staffOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 200, body: toOpsState(await decisions.close(tx, actor, req.params.id, { reason: req.body.reason, restoreSignIn: req.body.restore_sign_in })) }));
  });

  app.post('/v1/ops/decisions/:id/approve', {
    config: { access: lead, idempotent: true }, schema: { summary: 'Approve someone else’s decision', description: 'It takes effect at once.', params: uuidParam, body: z.strictObject({ reason: reason.optional() }), response: { 200: decisionState } },
  }, async (req, reply) => {
    const actor = staffOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 200, body: toDecisionState(await decisions.check(tx, actor, req.params.id, { approve: true, reason: req.body.reason })) }));
  });
  app.post('/v1/ops/decisions/:id/reject', {
    config: { access: lead, idempotent: true }, schema: { summary: 'Turn someone else’s decision down', description: 'The case can be decided again. The parties hear nothing.', params: uuidParam, body: z.strictObject({ reason }), response: { 200: decisionState } },
  }, async (req, reply) => {
    const actor = staffOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 200, body: toDecisionState(await decisions.check(tx, actor, req.params.id, { approve: false, reason: req.body.reason })) }));
  });
  app.post('/v1/ops/decisions/:id/carry-out', {
    config: { access: team, idempotent: true }, schema: { summary: 'Move the money for a decision that was on hold', description: 'Only while case.decision_hold_days is above 0, and once the hold has ended. Nothing does this by itself.', params: uuidParam, body: z.strictObject({}), response: { 200: decisionState } },
  }, async (req, reply) => {
    const actor = staffOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 200, body: toDecisionState(await decisions.carryOut(tx, actor, req.params.id)) }));
  });
};

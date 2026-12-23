import { z } from 'zod';
import type { App } from '../../../platform/http/app.js';
import { idempotent, uuidParam } from '../../../platform/http/request.js';
import { toWire, wireMoney } from '../../../platform/money/index.js';
import { correction, type Item } from '../reconciliation.js';
import type { Services } from '../services.js';
import { day, reasonText, staffOf, when } from './common.js';

const viewers = { staff: ['finance_ops', 'admin'] } as const;
const finance = { staff: ['finance_ops'] } as const;
const STATUSES = ['open', 'awaiting_approval', 'resolved'] as const;
const itemView = z.object({
  id: z.uuid(), kind: z.enum(['amount_differs', 'unknown_at_kribb', 'missing_at_partner', 'balance_short']), ref: z.string(), deal_id: z.uuid().nullable(), expected: wireMoney.nullable(), actual: wireMoney.nullable(),
  status: z.enum(STATUSES), resolution: z.string().nullable(), created_at: when, resolved_at: when.nullable(),
}).meta({ id: 'ReconciliationItem' });
const toItem = (i: Item): z.infer<typeof itemView> => ({
  id: i.id, kind: i.kind as 'balance_short', ref: i.ref, deal_id: i.dealId, expected: i.expected === null ? null : toWire(i.expected), actual: i.actual === null ? null : toWire(i.actual),
  status: i.status as 'open', resolution: i.resolution, created_at: i.createdAt.toISOString(), resolved_at: i.resolvedAt?.toISOString() ?? null,
});
const overviewView = z.object({
  owed_to_others: wireMoney.describe('Held for, or owed to, everyone but Kribb'), must_be_at_partner: wireMoney,
  runs: z.array(z.object({ for_date: day, status: z.enum(['running', 'matched', 'mismatched']), finished_at: when.nullable(), totals: z.record(z.string(), z.unknown()) })), items: z.array(itemView),
}).meta({ id: 'Reconciliation' });
const body = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('propose'), reason: reasonText, evidence: reasonText.describe('Where to look: a partner ticket, a statement line'), correction }),
  z.strictObject({ action: z.literal('approve'), reason: reasonText }),
  z.strictObject({ action: z.literal('reject'), reason: reasonText }),
]);

export const registerReconciliationRoutes = (app: App, { ctx, reconciliation }: Services): void => {
  app.get('/v1/ops/reconciliation', {
    config: { access: viewers }, schema: { summary: 'Differences between the partner and our books', querystring: z.strictObject({ status: z.enum(STATUSES).optional().describe('Left out: everything not resolved') }), response: { 200: overviewView } },
  }, async (req, reply) => {
    await ctx.authorize(staffOf(req), 'reconciliation.view', { context: { accountStatus: 'active' }, entity: { type: 'reconciliation', id: null } });
    const o = await reconciliation.overview({ status: req.query.status });
    reply.header('cache-control', 'no-store');
    return {
      owed_to_others: toWire(o.balance.owed), must_be_at_partner: toWire(o.balance.needed), items: o.items.map(toItem),
      runs: o.runs.map((r) => ({ for_date: r.forDate, status: r.status as 'matched', finished_at: r.finishedAt?.toISOString() ?? null, totals: r.totals as Record<string, unknown> })),
    };
  });
  app.post('/v1/ops/reconciliation/items/:id/resolve', {
    config: { access: finance, idempotent: true },
    schema: { summary: 'Settle a difference (two people)', description: 'One person proposes with a reason and evidence. Another approves or rejects. Approving posts the correction as a new journal and lets the deal go on.', params: uuidParam, body, response: { 200: itemView } },
  }, async (req, reply) => idempotent(ctx.idempotency, req, reply, async (tx) => {
    const [actor, b, { id }] = [staffOf(req), req.body, req.params];
    return { status: 200, body: toItem(b.action === 'propose' ? await reconciliation.propose(tx, actor, id, b) : await reconciliation.decide(tx, actor, id, { approve: b.action === 'approve', reason: b.reason })) };
  }));
};

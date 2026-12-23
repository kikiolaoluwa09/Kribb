import { z } from 'zod';
import type { App } from '../../../platform/http/app.js';
import { registerWebhook } from '../../../platform/http/webhooks.js';
import { idempotent, idempotentWithProvider, requireStepUp, uuidParam } from '../../../platform/http/request.js';
import { toWire, wireMoney } from '../../../platform/money/index.js';
import { deadline } from '../../../platform/time/index.js';
import { MONEY_STATUSES, PERIODS, type Month, type Waiting } from '../money-views.js';
import { PARTNER } from '../partner-events.js';
import { readLines, type Receipt } from '../receipts.js';
import type { Services } from '../services.js';
import type { Payout, PayoutAccount } from '../store.js';
import { agent, day, earners, empty, everyRole, landlord, userOf, when } from './common.js';

const PAYOUT_STATUSES = ['waiting_for_account', 'payout_processing', 'paid', 'payout_failed'] as const;
const payoutView = z.object({
  id: z.uuid(), reference: z.string().nullable(), deal_id: z.uuid(), amount: wireMoney, status: z.enum(PAYOUT_STATUSES), action: z.enum(['add_payout_account', 'fix_payout_account']).nullable(),
  failure_reason: z.string().nullable(), account_last4: z.string().nullable(), attempt: z.int(), paid_at: when.nullable(), receipt_id: z.uuid().nullable(),
}).meta({ id: 'Payout' });
const toPayout = (p: Payout, last4: string | null, receiptId: string | null): z.infer<typeof payoutView> => {
  const status = p.status === 'pending_release' ? 'waiting_for_account' : p.status === 'paid' ? 'paid' : p.status === 'failed' || p.status === 'returned' ? 'payout_failed' : 'payout_processing';
  return {
    id: p.id, reference: p.reference, deal_id: p.dealId!, amount: toWire(p.amount), status, action: status === 'waiting_for_account' ? 'add_payout_account' : status === 'payout_failed' && p.failureReason !== 'bank_unavailable' ? 'fix_payout_account' : null,
    failure_reason: p.failureReason, account_last4: last4, attempt: p.attempt, paid_at: p.paidAt?.toISOString() ?? null, receipt_id: receiptId,
  };
};
const accountView = z.object({
  id: z.uuid(), bank_code: z.string(), last4: z.string(), account_name: z.string(), status: z.enum(['security_wait', 'active', 'stopped', 'name_mismatch', 'replaced']),
  active_from: z.object({ at: when, display_lagos: z.string() }).nullable(), can_stop: z.boolean().describe('Shows “Stop this change”'),
}).meta({ id: 'PayoutAccount' });
const toAccount = (a: PayoutAccount): z.infer<typeof accountView> => ({
  id: a.id, bank_code: a.bankCode, last4: a.accountLast4, account_name: a.accountName, status: a.status as 'active', active_from: a.activeFrom && deadline(a.activeFrom), can_stop: a.status === 'security_wait' || a.status === 'active',
});
const receiptView = z.object({
  id: z.uuid(), reference: z.string(), kind: z.enum(['payment', 'refund', 'pass', 'payout']), issued_at: when, total: wireMoney,
  lines: z.array(z.object({ code: z.string(), label: z.string(), amount: wireMoney, vat_included: z.object({ amount: wireMoney, bps: z.int() }).optional() })),
}).meta({ id: 'Receipt' });
const toReceipt = (r: Receipt): z.infer<typeof receiptView> => ({
  id: r.id, reference: r.reference, kind: r.kind as 'payment', issued_at: r.issuedAt.toISOString(), total: toWire(r.total),
  lines: readLines(r.lines).map((l) => ({ code: l.code, label: l.label, amount: toWire(l.amount), ...(l.vat_included ? { vat_included: { amount: toWire(l.vat_included.amount), bps: l.vat_included.bps } } : {}) })),
});
const months = z.array(z.object({ month: z.string().describe('YYYY-MM, Lagos'), amount: wireMoney })).describe('The last 12 months, oldest first');
const waitingView = z.array(z.object({ deal_id: z.uuid(), reference: z.string(), move_in_on: day.nullable(), money_status: z.enum(MONEY_STATUSES), amount: wireMoney })).describe('Paid by the renter and not released yet');
const toMonths = (rows: Month[]) => rows.map((m) => ({ month: m.month, amount: toWire(m.amount) }));
const toWaiting = (rows: Waiting[]) => rows.map((w) => ({ deal_id: w.dealId, reference: w.reference, move_in_on: w.moveInOn, money_status: w.status, amount: toWire(w.amount) }));
const incomeView = z.object({
  on_its_way: wireMoney.describe('Released and not paid by the bank yet'), received_this_year: wireMoney, deposits_held: wireMoney.describe('Caution deposits paid to you, which you owe back at the end of each tenancy'), by_month: months, waiting: waitingView, payouts: z.array(payoutView),
}).meta({ id: 'Income' });
const earningsView = z.object({ period: z.enum(PERIODS), released: wireMoney.describe('Paid to you this month, quarter or year so far'), by_month: months, still_to_come: wireMoney.describe('On its way, and waiting for a move-in'), on_its_way: wireMoney, waiting: waitingView, payouts: z.array(payoutView) }).meta({ id: 'Earnings' });

export const registerPayoutRoutes = (app: App, { ctx, accounts, views, receipts, partnerEvents }: Services): void => {
  // ── Payout accounts ─────────────────────────────────────────
  app.get('/v1/me/payout-accounts', {
    config: { access: earners }, schema: { summary: 'Where I am paid', response: { 200: z.object({ data: z.array(accountView), frozen_until: when.nullable().describe('After a number change, nothing can be added until then') }) } },
  }, async (req, reply) => {
    const { id } = userOf(req);
    reply.header('cache-control', 'no-store');
    return { data: (await accounts.list(id)).map(toAccount), frozen_until: (await accounts.frozenUntil(id))?.toISOString() ?? null };
  });
  app.post('/v1/me/payout-accounts', {
    config: { access: earners, idempotent: true, rateLimit: 'auth_ip' }, preHandler: requireStepUp(ctx.ports.sessions),
    schema: { summary: 'Add a payout account', description: 'The name on it must be your verified name. It starts after 48 hours; until then money goes to the old one. We keep only the last four digits.', body: z.strictObject({ bank_code: z.string().regex(/^\d{3,6}$/), account_number: z.string().regex(/^\d{10}$/) }), response: { 201: accountView } },
  }, async (req, reply) => {
    const actor = userOf(req);
    await ctx.authorize(actor, 'payout_account.change', { resource: { ownerId: actor.id }, context: { accountStatus: req.session!.accountStatus }, entity: { type: 'payout_account', id: null } });
    return idempotentWithProvider(ctx.idempotency, req, reply, async () => ({ status: 201, body: toAccount(await accounts.add(actor, { bankCode: req.body.bank_code, accountNumber: req.body.account_number })) }));
  });
  app.post('/v1/me/payout-accounts/:id/stop', {
    config: { access: earners, idempotent: true },
    schema: { summary: 'Stop this change', description: 'For an account you didn’t add. It is removed, you’re signed out everywhere, and sign-in stays locked until our team has checked with you.', params: uuidParam, body: empty, response: { 200: accountView } },
  }, async (req, reply) => idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 200, body: toAccount(await accounts.stop(tx, userOf(req), req.params.id)) })));

  // ── Payouts, income and earnings ────────────────────────────
  const withReceipts = async (rows: Payout[]) => { const ids = await receipts.forSource('payout', rows.map((p) => p.id)); return rows.map((p) => toPayout(p, null, ids.get(p.id) ?? null)); };
  app.get('/v1/payouts/:id', {
    config: { access: earners, allowSuspended: true }, schema: { summary: 'One of my payouts', params: uuidParam, response: { 200: payoutView } },
  }, async (req, reply) => {
    const { row, account } = await views.payout(userOf(req), req.params.id);
    reply.header('cache-control', 'no-store');
    return toPayout(row, account?.accountLast4 ?? null, (await receipts.forSource('payout', [row.id])).get(row.id) ?? null);
  });
  app.get('/v1/me/income', { config: { access: landlord }, schema: { summary: 'My rental income', response: { 200: incomeView } } }, async (req, reply) => {
    const i = await views.income(userOf(req).id);
    reply.header('cache-control', 'no-store');
    return { on_its_way: toWire(i.onItsWay), received_this_year: toWire(i.receivedThisYear), deposits_held: toWire(i.depositsHeld), by_month: toMonths(i.byMonth), waiting: toWaiting(i.waiting), payouts: await withReceipts(i.payouts) };
  });
  app.get('/v1/me/earnings', {
    config: { access: agent }, schema: { summary: 'My commission', querystring: z.strictObject({ period: z.enum(PERIODS).default('month') }), response: { 200: earningsView } },
  }, async (req, reply) => {
    const e = await views.earnings(userOf(req).id, req.query.period);
    reply.header('cache-control', 'no-store');
    return { period: e.period, released: toWire(e.released), by_month: toMonths(e.byMonth), still_to_come: toWire(e.stillToCome), on_its_way: toWire(e.onItsWay), waiting: toWaiting(e.waiting), payouts: await withReceipts(e.payouts) };
  });
  app.post('/v1/me/statements', {
    config: { access: earners, idempotent: true },
    schema: { summary: 'Make a statement of what I was paid', description: 'Up to 366 days. The link works for 15 minutes.', body: z.strictObject({ from: day, to: day, format: z.enum(['pdf', 'csv']) }), response: { 201: z.object({ url: z.string(), expires_at: when }).meta({ id: 'Statement' }) } },
  }, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    return idempotentWithProvider(ctx.idempotency, req, reply, async () => { const s = await views.statement(userOf(req), req.body); return { status: 201, body: { url: s.url, expires_at: s.expiresAt.toISOString() } }; });
  });

  // ── Receipts ────────────────────────────────────────────────
  app.get('/v1/receipts/:id', {
    config: { access: everyRole, allowSuspended: true }, schema: { summary: 'One of my receipts', params: uuidParam, response: { 200: receiptView } },
  }, async (req, reply) => { reply.header('cache-control', 'no-store'); return toReceipt(await receipts.read(userOf(req), req.params.id)); });
  app.get('/v1/receipts/:id.pdf', {
    config: { access: everyRole, allowSuspended: true }, schema: { summary: 'One of my receipts, as a PDF', params: uuidParam, response: { 200: z.unknown().describe('application/pdf') } },
  }, async (req, reply) => {
    const row = await receipts.read(userOf(req), req.params.id);
    return reply.header('cache-control', 'no-store').header('content-disposition', `attachment; filename="${row.reference}.pdf"`).type('application/pdf').send(await receipts.pdf(row));
  });

  registerWebhook(app, ctx, { path: '/webhooks/payments', partner: PARTNER, verify: (raw, headers) => ctx.adapters.payment.verifyWebhook(raw, headers), keep: partnerEvents.keep, handle: partnerEvents.received });
};

import { z } from 'zod';
import { DEAL_STATUSES, type DealView } from '../../../contracts/index.js';
import type { App } from '../../../platform/http/app.js';
import { pageOf, pageQuery, toPage } from '../../../platform/http/pagination.js';
import { idempotencyKey, idempotent, idempotentWithProvider, uuidParam } from '../../../platform/http/request.js';
import { toWire, wireMoney } from '../../../platform/money/index.js';
import { deadline, addMinutes } from '../../../platform/time/index.js';
import { defineView } from '../../../policies/serializer.js';
import type { Cancellation } from '../cancellations.js';
import { MONEY_STATUSES, moneyStatus } from '../money-views.js';
import type { Services } from '../services.js';
import type { Payment } from '../store.js';
import { empty, everyRole, reasonText, renter, userOf, when } from './common.js';

const moment = z.object({ at: when, display_lagos: z.string() });
const paymentView = z.object({
  id: z.uuid(), purpose: z.enum(['deal', 'pass', 'boost_pack', 'seat']), deal_id: z.uuid().nullable(), amount: wireMoney, method: z.enum(['bank_transfer', 'card']),
  status: z.enum(['awaiting_transfer', 'processing', 'confirmed', 'failed', 'returned', 'expired']).describe('This payment only'),
  money_status: z.enum(MONEY_STATUSES).describe('Where the deal’s money is now'), money_location: z.string().nullable(),
  bank_account: z.object({ bank: z.string(), number: z.string(), name: z.string() }).nullable().describe('Pay the exact amount into it before it expires'), checkout_url: z.string().nullable().describe('The partner’s own card page'),
  pay_before: moment.nullable(), message: z.string().nullable().describe('Show this instead of any way to pay again'), failure_reason: z.string().nullable(),
  refunds: z.array(z.object({ id: z.uuid(), amount: wireMoney, status: z.enum(['processing', 'refunded']) })), receipt_id: z.uuid().nullable(), created_at: when,
}).meta({ id: 'Payment' });
type PaymentModel = z.infer<typeof paymentView>;
const forPayer = defineView<PaymentModel>()({ renter: Object.keys(paymentView.shape) as (keyof PaymentModel)[] });

const cancellationView = z.object({
  id: z.uuid(), deal_id: z.uuid(), requested_by: z.enum(['renter', 'landlord']), status: z.enum(['pending', 'agreed', 'declined', 'case_opened', 'not_upheld']), reason: z.string().nullable(), answer_by: moment.nullable(), case_id: z.uuid().nullable(),
  deal_status: z.enum(DEAL_STATUSES), money_status: z.enum(MONEY_STATUSES),
}).meta({ id: 'Cancellation' });
const moveInView = z.object({ deal_id: z.uuid(), status: z.enum(DEAL_STATUSES), money_status: z.enum(MONEY_STATUSES), renter_confirmed: z.boolean(), landlord_confirmed: z.boolean() }).meta({ id: 'MoveIn' });
const toMoveIn = (d: DealView): z.infer<typeof moveInView> => ({ deal_id: d.id, status: d.status, money_status: moneyStatus(d.status), renter_confirmed: d.renterConfirmedAt !== null, landlord_confirmed: d.landlordConfirmedAt !== null });
const cancellationParams = uuidParam.extend({ cancellationId: z.uuid() });

export const registerPaymentRoutes = (app: App, { ctx, collections, views, receipts, moveIn, cancellations, store }: Services): void => {
  /** Built for each request, so a status is never older than the request. */
  const toViews = async (rows: Payment[]): Promise<PaymentModel[]> => {
    const wait = (await ctx.config.getConfig('payment.follow_up_minutes', ctx.clock.now())).ask_partner;
    const [refunds, paid, passes] = await Promise.all([views.refundsOf(rows.map((r) => r.id)), receipts.forSource('payment', rows.map((r) => r.id)), receipts.forSource('pass', rows.map((r) => r.id))]);
    return Promise.all(rows.map(async (r) => {
      const deal = r.dealId && r.status === 'confirmed' ? await ctx.ports.deals.get(r.dealId) : null;
      const money = deal ? moneyStatus(deal.status) : r.status === 'processing' ? 'payment_processing' : 'none';
      const place = ['held', 'disputed', 'under_review', 'release_approved'].includes(money) ? 'held' : money === 'refund_processing' ? 'refunding' : ['payout_processing', 'payout_failed', 'paid'].includes(money) ? 'released' : null;
      const payable = r.status === 'awaiting_transfer';
      const slow = r.status === 'processing' && r.processingSince !== null && ctx.clock.now() >= addMinutes(r.processingSince, wait);
      return forPayer('renter', {
        id: r.id, purpose: r.purpose as 'deal', deal_id: r.dealId, amount: toWire(r.amount), method: r.method as 'card', status: r.status as 'processing', money_status: money,
        money_location: place && ctx.openPolicies.custody.fundsLocationLabel({ viewer: 'renter', state: place }).text,
        bank_account: payable ? (r.virtualAccount as PaymentModel['bank_account']) : null, checkout_url: payable ? r.checkoutUrl : null, pay_before: payable && r.expiresAt ? deadline(r.expiresAt) : null,
        message: slow ? 'Checking with your bank. Do not pay again.' : null, failure_reason: r.failureReason,
        refunds: refunds.filter((x) => x.paymentId === r.id).map((x) => ({ id: x.id, amount: toWire(x.amount), status: x.status === 'succeeded' ? 'refunded' as const : 'processing' as const })),
        receipt_id: paid.get(r.id) ?? passes.get(r.id) ?? null, created_at: r.createdAt!.toISOString(),
      });
    }));
  };
  const one = async (r: Payment): Promise<PaymentModel> => (await toViews([r]))[0]!;

  app.post('/v1/deals/:id/payments', {
    config: { access: renter, idempotent: true, rateLimit: 'payment_start' },
    schema: {
      summary: 'Start paying for a home', description: 'The amount comes from the terms you agreed to. Gives a bank account or a card page for exactly that amount, open until the pay-by time.',
      params: uuidParam, body: z.strictObject({ method: z.enum(['bank_transfer', 'card']), terms_version: z.int().min(1).describe('The version on the screen') }), response: { 201: paymentView },
    },
  }, async (req, reply) => {
    const actor = userOf(req);
    reply.header('cache-control', 'no-store');
    return idempotentWithProvider(ctx.idempotency, req, reply, async () => ({ status: 201, body: await one(await collections.start(actor, req.params.id, { method: req.body.method, termsVersion: req.body.terms_version, key: idempotencyKey(req) })) }));
  });
  app.get('/v1/payments/:id', {
    config: { access: renter, allowSuspended: true },
    schema: { summary: 'One of my payments', params: uuidParam, response: { 200: paymentView } },
  }, async (req, reply) => { reply.header('cache-control', 'no-store'); return one(await collections.read(userOf(req), req.params.id)); });
  app.get('/v1/me/payments', {
    config: { access: renter, allowSuspended: true },
    schema: { summary: 'My payments, newest first', querystring: pageQuery(['newest']), response: { 200: pageOf(paymentView) } },
  }, async (req, reply) => {
    const { limit, cursor } = req.query;
    const page = toPage(await views.myPayments(userOf(req).id, { limit, cursor }), limit, 'newest', (r) => [r.id, r.id], (r) => r);
    reply.header('cache-control', 'no-store');
    return { ...page, data: await toViews(page.data) };
  });
  app.post('/v1/payments/:id/reports', {
    config: { access: renter, idempotent: true },
    schema: {
      summary: 'Tell us about a problem with a payment', description: 'Finance looks into it. It doesn’t move any money by itself.', params: uuidParam,
      body: z.strictObject({ reason: z.enum(['paid_not_shown', 'paid_twice', 'wrong_amount', 'refund_missing', 'other']), details: reasonText.optional() }), response: { 201: z.object({ id: z.uuid(), status: z.literal('open') }).meta({ id: 'PaymentReport' }) },
    },
  }, async (req, reply) => idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 201, body: { id: await collections.report(tx, userOf(req), req.params.id, { reason: req.body.reason, details: req.body.details ?? null }), status: 'open' } })));

  app.post('/v1/deals/:id/move-in/confirm', {
    config: { access: everyRole, idempotent: true },
    schema: { summary: 'Confirm the move-in (renter or landlord)', description: 'From the move-in date. When both have confirmed and there is no open case, the money is released. It can’t be taken back; raise a case instead.', params: uuidParam, body: empty, response: { 200: moveInView } },
  }, async (req, reply) => idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 200, body: toMoveIn(await moveIn.confirm(tx, userOf(req), req.params.id)) })));

  const toCancellation = async (c: Cancellation, d: DealView): Promise<z.infer<typeof cancellationView>> => ({
    id: c.id, deal_id: c.dealId, requested_by: c.requestedRole as 'renter', status: c.status as 'pending', reason: c.reason, answer_by: c.answerBy && deadline(c.answerBy), case_id: c.caseId, deal_status: d.status, money_status: moneyStatus(d.status),
  });
  app.post('/v1/deals/:id/cancellation', {
    config: { access: everyRole, idempotent: true },
    schema: { summary: 'Cancel before the move-in date', description: 'If the landlord cancels, the renter gets everything back. If the renter asks, the landlord has 2 working days to agree; after that a case is opened.', params: uuidParam, body: z.strictObject({ reason: reasonText }), response: { 201: cancellationView } },
  }, async (req, reply) => idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 201, body: await toCancellation(await cancellations.request(tx, userOf(req), req.params.id, req.body.reason), await store.deal(req.params.id, tx)) })));
  for (const [answer, summary] of [['agree', 'Agree to the cancellation (landlord): the renter gets everything back'], ['decline', 'Decline the cancellation (landlord): a case is opened']] as const) {
    app.post(`/v1/deals/:id/cancellation/:cancellationId/${answer}`, {
      config: { access: everyRole, idempotent: true }, schema: { summary, params: cancellationParams, body: empty, response: { 200: cancellationView } },
    }, async (req, reply) => idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 200, body: await toCancellation(await cancellations[answer](tx, userOf(req), req.params.id, req.params.cancellationId), await store.deal(req.params.id, tx)) })));
  }
};

import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { BankReason, Collection, ParsedEvent, PartnerPayout, PartnerRefund, PartnerTransaction, PaymentPartner, Recipient, Transfer } from '../../contracts/adapters.js';
import { kobo } from '../../platform/money/index.js';
import { lagosDayAt, type Clock } from '../../platform/time/index.js';
import { ProviderError } from '../guard.js';
import { callJson } from '../http.js';
import { SIGNATURE_MAX_AGE_MS, WebhookError } from '../webhook-signature.js';
import type { PartnerEventType } from './events.js';

/**
 * Bachs. The paths and the hold, transfer, payout and refund steps follow spec 10.2. Their API reference could not be read
 * while this was written, so field names marked (unverified) must be checked in the sandbox before go-live (G-106).
 * Nothing outside this file sees a Bachs name, status or event.
 */
const HOSTS = { sandbox: { url: 'https://sandbox-api.bachs.io', key: 'sk_sandbox_' }, live: { url: 'https://api.bachs.io', key: 'sk_live_' } } as const;
const NAME = 'payment';
const amount = z.int().nonnegative();

const session = z.object({ // (unverified)
  id: z.string(), status: z.string(), amount_received: amount.nullish(), client_reference_id: z.string().nullish(), url: z.string().nullish(), failure_code: z.string().nullish(),
  payer: z.object({ name: z.string().nullish(), name_match: z.boolean().nullish() }).nullish(),
  bank_account: z.object({ bank_name: z.string(), account_number: z.string(), account_name: z.string() }).nullish(),
});
const transfer = z.object({ id: z.string(), destination: z.string(), amount, status: z.string().nullish(), failure_code: z.string().nullish() });
const movement = z.object({ id: z.string(), status: z.string(), amount: amount.nullish(), failure_code: z.string().nullish() });
const listOf = <T extends z.ZodType>(item: T) => z.object({ data: z.array(item), next_cursor: z.string().nullish() });
const envelope = z.object({ id: z.string(), type: z.string(), data: z.unknown() });

const COLLECTION: Record<string, Collection['status']> = { open: 'awaiting_transfer', pending: 'awaiting_transfer', processing: 'processing', completed: 'confirmed', failed: 'failed', returned: 'returned', reversed: 'returned', expired: 'expired' };
const PAYOUT: Record<string, PartnerPayout['status']> = { pending: 'processing', processing: 'processing', in_transit: 'processing', paid: 'paid', failed: 'failed', returned: 'returned' };
const REFUND: Record<string, PartnerRefund['status']> = { pending: 'pending', processing: 'pending', succeeded: 'succeeded', failed: 'failed' };
const KIND: Record<string, PartnerTransaction['kind']> = { checkout: 'collection', payment: 'collection', transfer: 'transfer', payout: 'payout', refund: 'refund', fee: 'fee' };
const REASON: Record<string, BankReason> = {
  account_closed: 'account_closed', invalid_account: 'account_invalid', account_name_mismatch: 'name_mismatch', payer_name_mismatch: 'name_mismatch', insufficient_funds: 'insufficient_funds', declined: 'declined', bank_unavailable: 'bank_unavailable',
};
const EVENTS: Record<string, PartnerEventType> = {
  'checkout.processing': 'collection.processing', 'checkout.completed': 'collection.confirmed', 'checkout.failed': 'collection.failed', 'checkout.returned': 'collection.returned',
  'payout.paid': 'payout.paid', 'payout.failed': 'payout.failed', 'payout.returned': 'payout.returned', 'refund.succeeded': 'refund.succeeded', 'refund.failed': 'refund.failed', 'dispute.created': 'dispute.created',
};
/** A status we don't know could mean anything, so it counts as an answer we didn't get. Never as success. */
const known = <T>(map: Record<string, T>, status: string): T => {
  const found = Object.hasOwn(map, status) ? map[status] : undefined;
  if (found === undefined) throw new ProviderError(NAME, 'unavailable', true, { cause: new Error('unknown status') });
  return found;
};
const reasonOf = (code: string | null | undefined): { failureReason?: BankReason } => (code ? { failureReason: REASON[code] ?? 'other' } : {});

const toCollection = (s: z.output<typeof session>): Collection => ({
  ref: s.id, status: known(COLLECTION, s.status), amountReceived: s.amount_received == null ? null : kobo(s.amount_received), payerName: s.payer?.name ?? null, payerNameMatch: s.payer?.name_match ?? null,
  ...(s.client_reference_id ? { reference: s.client_reference_id } : {}), ...(s.url ? { checkoutUrl: s.url } : {}), ...reasonOf(s.failure_code),
  ...(s.bank_account ? { virtualAccount: { bank: s.bank_account.bank_name, number: s.bank_account.account_number, name: s.bank_account.account_name } } : {}),
});
const toTransfer = (t: z.output<typeof transfer>, recipientAccountId = t.destination): Transfer => ({ ref: t.id, recipientAccountId, amount: kobo(t.amount), status: t.status === 'failed' ? 'failed' : 'created', ...reasonOf(t.failure_code) });
const toPayout = (p: z.output<typeof movement>): PartnerPayout => ({ ref: p.id, status: known(PAYOUT, p.status), ...reasonOf(p.failure_code) });
const toRefund = (r: z.output<typeof movement>): PartnerRefund => ({ ref: r.id, status: known(REFUND, r.status) });

export interface BachsOptions { mode: 'sandbox' | 'live'; apiKey: string; webhookSecret: string; baseUrl?: string | undefined; clock: Clock }

export const createBachs = (o: BachsOptions): PaymentPartner => {
  const host = HOSTS[o.mode];
  if (!o.apiKey.startsWith(host.key)) throw new Error('PAYMENT_API_KEY is not a key for PAYMENT_PARTNER_MODE');
  const base = (o.baseUrl ?? host.url).replace(/\/$/, '');
  const headers = (more: Record<string, string> = {}) => ({ authorization: `Bearer ${o.apiKey}`, ...more });
  const get = <S extends z.ZodType>(path: string, answer: S) => callJson(NAME, `${base}${path}`, { method: 'GET', headers: headers() }, answer);
  /** `account` acts on a recipient's own balance instead of Kribb's. */
  const post = <S extends z.ZodType>(path: string, body: object, answer: S, i: { key?: string; account?: string } = {}) =>
    callJson(NAME, `${base}${path}`, { method: 'POST', body, headers: headers({ ...(i.key ? { 'Idempotency-Key': i.key } : {}), ...(i.account ? { 'X-Account-Id': i.account } : {}) }) }, answer);
  /** Each write also carries its key as metadata, so it can be found again after a timeout. (unverified) */
  const find = async <T extends z.ZodType>(path: string, key: string, item: T): Promise<z.output<T> | null> => (await get(`${path}?metadata[kribb_key]=${encodeURIComponent(key)}&limit=1`, listOf(item))).data[0] ?? null;
  const tag = (key: string) => ({ metadata: { kribb_key: key } });
  const at = (path: string, ref: string) => `${path}/${encodeURIComponent(ref)}`;

  return {
    /** Paid into Kribb's own balance and held there: no transfer_data and no X-Account-Id, so nothing goes to anyone by itself. */
    createCollection: async (i) => toCollection(await post('/v1/checkout-sessions', {
      amount: i.amount, currency: 'NGN', payment_method_types: [i.method], client_reference_id: i.reference, customer: { name: i.payerName }, expires_at: i.expiresAt.toISOString(), ...tag(i.idempotencyKey),
    }, session, { key: i.idempotencyKey })),
    getCollection: async (ref) => toCollection(await get(at('/v1/checkout-sessions', ref), session)),
    async findCollection(key) { const s = await find('/v1/checkout-sessions', key, session); return s && toCollection(s); },

    async release(i) {
      const [only, ...rest] = i.transfers;
      // One key can answer for only one transfer.
      if (!only || rest.length > 0) throw new ProviderError(NAME, 'rejected', false, { cause: new Error('send one transfer at a time') });
      return [toTransfer(await post('/v1/transfers', { amount: only.amount, currency: 'NGN', destination: only.recipientAccountId, transfer_group: i.dealRef, ...tag(i.idempotencyKey) }, transfer, { key: i.idempotencyKey }))];
    },
    takeBack: async (i) => toTransfer(await post('/v1/transfers', { amount: i.amount, currency: 'NGN', destination: 'self', ...tag(i.idempotencyKey) }, transfer, { key: i.idempotencyKey, account: i.recipientAccountId }), i.recipientAccountId),
    async findTransfer(key) { const t = await find('/v1/transfers', key, transfer); return t && toTransfer(t); },

    payout: async (i) => toPayout(await post('/v1/payouts', { amount: i.amount, currency: 'NGN', ...tag(i.idempotencyKey) }, movement, { key: i.idempotencyKey, account: i.recipientAccountId })),
    getPayout: async (ref) => toPayout(await get(at('/v1/payouts', ref), movement)),
    async findPayout(key) { const p = await find('/v1/payouts', key, movement); return p && toPayout(p); },

    refund: async (i) => toRefund(await post('/v1/refunds', { payment: i.paymentRef, amount: i.amount, ...tag(i.idempotencyKey) }, movement, { key: i.idempotencyKey })),
    getRefund: async (ref) => toRefund(await get(at('/v1/refunds', ref), movement)),
    async findRefund(key) { const r = await find('/v1/refunds', key, movement); return r && toRefund(r); },

    /** The account number is sent here and kept nowhere. The hold is set on each recipient too: automatic payouts would send money before we say so. (unverified) */
    async createRecipient(i): Promise<Recipient> {
      const a = await post('/v1/accounts', { type: 'recipient', external_id: i.userId, bank_account: { bank_code: i.bankCode, account_number: i.accountNumber } }, z.object({ id: z.string(), bank_account: z.object({ last4: z.string().length(4), account_name: z.string() }) }));
      await post('/v1/balance_settings', { payouts: { schedule: { interval: 'manual' } } }, z.object({}), { account: a.id });
      return { accountId: a.id, last4: a.bank_account.last4, accountName: a.bank_account.account_name };
    },
    resolveAccountName: async (bankCode, accountNumber) => (await post('/v1/bank-accounts/resolve', { bank_code: bankCode, account_number: accountNumber }, z.object({ account_name: z.string() }))).account_name,

    getBalance: async () => ({ available: (await get('/v1/balance', z.object({ available: z.int() }))).available }),
    automaticPayoutsOff: async () => (await get('/v1/balance_settings', z.object({ payouts: z.object({ schedule: z.object({ interval: z.string() }) }) }))).payouts.schedule.interval === 'manual',
    async listTransactions(day) {
      const out: PartnerTransaction[] = [];
      const range = `created_from=${encodeURIComponent(lagosDayAt(day).toISOString())}&created_before=${encodeURIComponent(lagosDayAt(day, 1).toISOString())}`;
      const line = z.object({ id: z.string(), type: z.string(), source: z.string(), amount, created_at: z.iso.datetime({ offset: true }) });
      for (let cursor: string | null | undefined = ''; cursor !== null && cursor !== undefined; ) {
        const page: z.output<ReturnType<typeof listOf<typeof line>>> = await get(`/v1/balance/transactions?${range}&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, listOf(line));
        for (const t of page.data) out.push({ ref: t.source, kind: known(KIND, t.type), amount: t.amount, at: new Date(t.created_at) });
        cursor = page.next_cursor ?? null;
      }
      return out;
    },

    /** X-Bachs-Signature-V2: t=<seconds>,v1=<hex HMAC-SHA256 of "t.body">. While a secret is being changed there are several v1 values, and any may match. */
    verifyWebhook(raw, h): ParsedEvent {
      const parts = (h.get('x-bachs-signature-v2') ?? '').split(',').map((p) => p.trim().split('='));
      const t = parts.find(([k]) => k === 't')?.[1] ?? '';
      const expected = createHmac('sha256', o.webhookSecret).update(`${t}.`).update(raw).digest();
      const good = parts.filter(([k]) => k === 'v1').some(([, v]) => { const given = Buffer.from(v ?? '', 'hex'); return given.length === expected.length && timingSafeEqual(given, expected); });
      if (!/^\d+$/.test(t) || !good) throw new WebhookError('bad_signature');
      const signedAt = new Date(Number(t) * 1000);
      if (Math.abs(o.clock.now().getTime() - signedAt.getTime()) > SIGNATURE_MAX_AGE_MS) throw new WebhookError('stale');
      let json: unknown;
      try { json = JSON.parse(raw.toString('utf8')); } catch { throw new WebhookError('malformed'); }
      const e = envelope.safeParse(json);
      if (!e.success) throw new WebhookError('malformed');
      const type: PartnerEventType = Object.hasOwn(EVENTS, e.data.type) ? EVENTS[e.data.type]! : 'partner.other';
      return { eventId: e.data.id, type, signedAt, data: dataFor(type, e.data.data) };
    },
  };
};

const dataFor = (type: PartnerEventType, data: unknown): unknown => {
  if (type === 'partner.other') return {};
  const read = <S extends z.ZodType>(s: S): z.output<S> => { const r = s.safeParse(data); if (!r.success) throw new WebhookError('malformed'); return r.data; };
  if (type === 'dispute.created') { const d = read(z.object({ payment: z.string(), amount: amount.nullish() })); return { ref: d.payment, amount: d.amount ?? null }; }
  if (type.startsWith('collection.')) {
    const s = read(session.partial().required({ id: true }));
    return { ref: s.id, reference: s.client_reference_id ?? null, amount_received: s.amount_received ?? null, payer_name: s.payer?.name ?? null, payer_name_match: s.payer?.name_match ?? null, ...(s.failure_code ? { failure_reason: REASON[s.failure_code] ?? 'other' } : {}) };
  }
  const m = read(movement.partial().required({ id: true }));
  return { ref: m.id, amount: m.amount ?? null, ...(m.failure_code ? { failure_reason: REASON[m.failure_code] ?? 'other' } : {}) };
};

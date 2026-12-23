import { createHmac } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { PaymentPartner } from '../../src/contracts/adapters.js';
import { createBachs } from '../../src/adapters/payment-partner/bachs.js';
import { namesMatch } from '../../src/modules/payments/names.js';
import { kobo } from '../../src/platform/money/index.js';
import { TestClock } from '../clock.js';

interface Call { method: string; url: string; headers: IncomingHttpHeaders; body: any } // eslint-disable-line @typescript-eslint/no-explicit-any
let server: Server;
let bank: PaymentPartner;
let calls: Call[] = [];
let answers: { status?: number; body: unknown }[] = [];
const clock = new TestClock();
const SECRET = 'whsec_test';
beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += String(d); }).on('end', () => {
      calls.push({ method: req.method!, url: decodeURIComponent(req.url!), headers: req.headers, body: raw ? JSON.parse(raw) : null });
      const a = answers.shift() ?? { body: {} };
      res.writeHead(a.status ?? 200, { 'content-type': 'application/json' }).end(JSON.stringify(a.body));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  bank = createBachs({ mode: 'sandbox', apiKey: 'sk_sandbox_x', webhookSecret: SECRET, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, clock });
});
afterAll(() => { server.close(); });
beforeEach(() => { calls = []; answers = []; });

describe('the partner’s API', () => {
  const session = { id: 'cs_1', status: 'open', bank_account: { bank_name: 'Wema', account_number: '9000000001', account_name: 'Kribb' } };
  it('[R1][R18] collects into the pooled balance, with nobody named as the receiver, under our key', async () => {
    answers = [{ body: session }];
    const c = await bank.createCollection({ amount: kobo(100), method: 'bank_transfer', reference: 'pay-1', payerName: 'Ada', expiresAt: new Date('2027-01-01T00:00:00Z'), idempotencyKey: 'k1' });
    expect(c).toMatchObject({ ref: 'cs_1', status: 'awaiting_transfer', virtualAccount: { bank: 'Wema' } });
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/v1/checkout-sessions', headers: { 'idempotency-key': 'k1' }, body: { amount: 100, metadata: { kribb_key: 'k1' } } });
    expect(calls[0]!.headers['x-account-id']).toBeUndefined();
    expect(JSON.stringify(calls[0]!.body)).not.toContain('transfer_data');
  });
  it('[R14] transfers one at a time, pays out from the recipient’s own account, and takes back from it', async () => {
    const trf = { id: 'tr_1', destination: 'acc_1', amount: 5 };
    answers = [{ body: trf }, { body: { id: 'po_1', status: 'in_transit' } }, { body: { ...trf, destination: 'self' } }];
    const one = { recipientAccountId: 'acc_1', amount: kobo(5) };
    expect(await bank.release({ dealRef: 'KRB-1', transfers: [one], idempotencyKey: 'k2' })).toMatchObject([{ ref: 'tr_1', status: 'created' }]);
    await expect(bank.release({ dealRef: 'KRB-1', transfers: [one, one], idempotencyKey: 'k2' })).rejects.toMatchObject({ kind: 'rejected' });
    expect(await bank.payout({ ...one, idempotencyKey: 'k3' })).toEqual({ ref: 'po_1', status: 'processing' });
    await bank.takeBack({ ...one, idempotencyKey: 'k4' });
    expect(calls.map((c) => [c.url, c.headers['x-account-id']])).toEqual([['/v1/transfers', undefined], ['/v1/payouts', 'acc_1'], ['/v1/transfers', 'acc_1']]);
  });
  it('[R17] every new recipient is set to be paid only when we say so', async () => {
    answers = [{ body: { id: 'acc_9', bank_account: { last4: '6789', account_name: 'ADA OBI' } } }, { body: {} }];
    expect(await bank.createRecipient({ userId: 'u', bankCode: '058', accountNumber: '0123456789' })).toEqual({ accountId: 'acc_9', last4: '6789', accountName: 'ADA OBI' });
    expect(calls[1]).toMatchObject({ url: '/v1/balance_settings', headers: { 'x-account-id': 'acc_9' }, body: { payouts: { schedule: { interval: 'manual' } } } });
  });
  it('[R18] finds what it sent by our key, or nothing', async () => {
    answers = [{ body: { data: [{ id: 'po_1', status: 'failed', failure_code: 'invalid_account' }] } }, { body: { data: [] } }, { body: { data: [{ id: 'tr', destination: 'a', amount: 1 }] } }, { body: { data: [session] } }];
    expect(await bank.findPayout('k3')).toEqual({ ref: 'po_1', status: 'failed', failureReason: 'account_invalid' });
    expect(await bank.findRefund('k')).toBeNull();
    expect(await bank.findTransfer('k')).toMatchObject({ ref: 'tr' });
    expect(await bank.findCollection('k')).toMatchObject({ ref: 'cs_1' });
    expect(calls[0]!.url).toBe('/v1/payouts?metadata[kribb_key]=k3&limit=1');
  });
  it('[E22] a status it doesn’t know is no answer, never a yes; a refusal isn’t tried again', async () => {
    answers = [{ body: { id: 'po', status: 'something_new' } }, { status: 400, body: {} }, { status: 502, body: {} }];
    await expect(bank.getPayout('po')).rejects.toMatchObject({ kind: 'unavailable', outcomeUnknown: true });
    await expect(bank.refund({ paymentRef: 'cs', amount: kobo(1), idempotencyKey: 'k' })).rejects.toMatchObject({ kind: 'rejected' });
    await expect(bank.getRefund('re')).rejects.toMatchObject({ kind: 'unavailable', outcomeUnknown: true });
  });
  it('reads a whole Lagos day, page by page', async () => {
    const line = { id: 'bt', type: 'checkout', source: 'cs_1', amount: 7, created_at: '2026-12-14T08:00:00+01:00' };
    answers = [{ body: { data: [line], next_cursor: 'c2' } }, { body: { data: [{ ...line, type: 'fee' }], next_cursor: null } }, { body: { available: 12 } }, { body: { payouts: { schedule: { interval: 'daily' } } } }, { body: { account_name: 'ADA' } }];
    expect((await bank.listTransactions('2026-12-14')).map((t) => [t.kind, t.ref, t.amount])).toEqual([['collection', 'cs_1', 7], ['fee', 'cs_1', 7]]);
    expect(calls[0]!.url).toContain('created_from=2026-12-13T23:00:00.000Z&created_before=2026-12-14T23:00:00.000Z');
    expect([await bank.getBalance(), await bank.automaticPayoutsOff(), await bank.resolveAccountName('058', '1')]).toEqual([{ available: 12 }, false, 'ADA']);
  });
  it('won’t start with a key for the wrong place', () => {
    expect(() => createBachs({ mode: 'live', apiKey: 'sk_sandbox_x', webhookSecret: SECRET, clock })).toThrow();
  });

  const signed = (event: object, o: { at?: number; secret?: string; extra?: string } = {}) => {
    const raw = Buffer.from(JSON.stringify(event));
    const t = o.at ?? Math.floor(clock.now().getTime() / 1000);
    return { raw, headers: new Headers({ 'x-bachs-signature-v2': `t=${t},${o.extra ?? ''}v1=${createHmac('sha256', o.secret ?? SECRET).update(`${t}.`).update(raw).digest('hex')}` }) };
  };
  const verify = (w: { raw: Buffer; headers: Headers }) => bank.verifyWebhook(w.raw, w.headers);
  const paid = { id: 'evt_1', type: 'checkout.completed', data: { id: 'cs_1', status: 'completed', amount_received: 100 } };
  it('[R24][G-30] takes a signed event, also while the secret is being changed, and nothing else', () => {
    expect(verify(signed(paid))).toMatchObject({ eventId: 'evt_1', type: 'collection.confirmed', data: { ref: 'cs_1', amount_received: 100 } });
    expect(verify(signed(paid, { extra: `v1=${'ab'.repeat(32)},` })).type).toBe('collection.confirmed');
    expect(() => verify(signed(paid, { secret: 'other' }))).toThrow();
    expect(() => verify(signed(paid, { at: clock.now().getTime() / 1000 - 301 }))).toThrow();
    expect(() => verify({ raw: signed(paid).raw, headers: new Headers() })).toThrow();
    expect(() => verify(signed({ nothing: 1 }))).toThrow();
  });
  it('maps every other event, and keeps quiet ones as “other”', () => {
    expect(verify(signed({ id: 'e', type: 'payout.failed', data: { id: 'po_1', failure_code: 'brand_new' } }))).toMatchObject({ type: 'payout.failed', data: { ref: 'po_1', failure_reason: 'other' } });
    expect(verify(signed({ id: 'e', type: 'dispute.created', data: { payment: 'cs_1' } }))).toMatchObject({ type: 'dispute.created', data: { ref: 'cs_1' } });
    expect(verify(signed({ id: 'e', type: 'customer.updated', data: { name: 'x' } }))).toMatchObject({ type: 'partner.other', data: {} });
  });
});

it.each([
  ['Ada Obi', 'OBI, ADA CHIOMA', true], ['Adé Òjó', 'ade ojo', true], ["Chi O'Neil", 'CHI ONEIL', true],
  ['Ada Obi', 'Ada Okafor', false], ['Obi', 'Ada Obi', false], ['Ada Ada', 'Ada Obi', false], ['', '', false],
])('[E5] “%s” and “%s” the same person: %s', (a, b, same) => { expect([namesMatch(a, b), namesMatch(b, a)]).toEqual([same, same]); });

import { describe, expect, it, vi } from 'vitest';
import { ProviderError, guardAdapter } from '../../src/adapters/guard.js';
import { FakeEmail } from '../../src/adapters/email/fake.js';
import { FakeIdentity } from '../../src/adapters/identity/fake.js';
import { FakeMaps } from '../../src/adapters/maps/fake.js';
import { PARTNER_EVENTS } from '../../src/adapters/payment-partner/events.js';
import { FakePaymentPartner } from '../../src/adapters/payment-partner/fake.js';
import { FakePush } from '../../src/adapters/push/fake.js';
import { FakeSms } from '../../src/adapters/sms/fake.js';
import { FakeVideo } from '../../src/adapters/video/fake.js';
import { FakeVoice } from '../../src/adapters/voice/fake.js';
import { signWebhook } from '../../src/adapters/webhook-signature.js';
import { kobo, naira } from '../../src/platform/money/index.js';
import { TestClock } from '../clock.js';
import { WORKED_DEAL } from '../fixtures/worked-deal.js';

const clock = new TestClock();
const collect = (p: FakePaymentPartner, key = 'k1', amount = WORKED_DEAL.renterPays) =>
  p.createCollection({ reference: 'KRB-1', amount, method: 'bank_transfer', payerName: 'Chidi', expiresAt: clock.now(), idempotencyKey: key });

describe('adapter guard', () => {
  const guard = (call: () => Promise<unknown>, extra: object = {}) => guardAdapter({ call, read: call }, { provider: 'x', reads: ['read'], timeoutMs: 20, backoffMs: 1, retries: 2, ...extra });
  const unavailable = (unknown: boolean) => async () => { throw new ProviderError('x', 'unavailable', unknown); };

  it('times out, and never resends a write whose outcome is unknown', async () => {
    const call = vi.fn(() => new Promise(() => undefined));
    await expect(guard(call).adapter.call()).rejects.toMatchObject({ kind: 'timeout', outcomeUnknown: true });
    expect(call).toHaveBeenCalledTimes(1);
  });
  it('retries reads, and writes that certainly did not arrive', async () => {
    const read = vi.fn(() => new Promise(() => undefined));
    await expect(guard(read).adapter.read()).rejects.toThrow('timeout');
    expect(read).toHaveBeenCalledTimes(3);
    const write = vi.fn(unavailable(false));
    write.mockImplementationOnce(unavailable(false)).mockResolvedValueOnce('sent' as never);
    expect(await guard(write).adapter.call()).toBe('sent');
  });
  it('treats an unknown error on a write as an unknown outcome', async () => {
    const call = vi.fn(async () => { throw new Error('socket hang up'); });
    await expect(guard(call).adapter.call()).rejects.toMatchObject({ outcomeUnknown: true });
    expect(call).toHaveBeenCalledTimes(1);
  });
  it('opens the circuit after repeated failures, then lets one call test it', async () => {
    let now = 0;
    const call = vi.fn(unavailable(true));
    const g = guard(call, { breaker: { failures: 2, openMs: 100 }, monotonic: () => now });
    for (let i = 0; i < 2; i++) await expect(g.adapter.call()).rejects.toThrow('unavailable');
    expect(g.breaker.isOpen()).toBe(true);
    await expect(g.adapter.call()).rejects.toMatchObject({ kind: 'circuit_open', outcomeUnknown: false });
    expect(call).toHaveBeenCalledTimes(2);
    now = 101;
    call.mockResolvedValueOnce('ok' as never);
    expect(await g.adapter.call()).toBe('ok');
    expect(g.breaker.isOpen()).toBe(false);
  });
  it('does not count a refusal as an outage', async () => {
    const g = guard(async () => { throw new ProviderError('x', 'rejected', false); }, { breaker: { failures: 1, openMs: 100 } });
    await expect(g.adapter.call()).rejects.toThrow('rejected');
    expect(g.breaker.isOpen()).toBe(false);
  });
});

describe('payment partner fake', () => {
  it('keeps one pooled balance and takes fees out of it (G-15)', async () => {
    const p = new FakePaymentPartner({ clock });
    const { ref } = await collect(p);
    p.confirmPayment(ref);
    expect((await p.getBalance()).available).toBe(278_600_000); // ₦2,788,000 less the ₦2,000 fee
    const landlord = await p.createRecipient({ userId: 'u', bankCode: '058', accountNumber: '0123456789' });
    expect(landlord.last4).toBe('6789');
    const all = { dealRef: 'KRB-1', transfers: [{ recipientAccountId: landlord.accountId, amount: WORKED_DEAL.renterPays }], idempotencyKey: 'r0' };
    await expect(p.release(all)).rejects.toMatchObject({ kind: 'rejected' }); // the shortfall 05's fee float covers
    const [t] = await p.release({ ...all, transfers: [{ recipientAccountId: landlord.accountId, amount: WORKED_DEAL.landlordReceives }], idempotencyKey: 'r1' });
    expect(p.recipientBalance(landlord.accountId)).toBe(WORKED_DEAL.landlordReceives);
    expect(await p.findTransfer('r1')).toEqual(t);
    expect(await p.findTransfer('nope')).toBeNull();
    const payout = await p.payout({ recipientAccountId: landlord.accountId, amount: WORKED_DEAL.landlordReceives, idempotencyKey: 'p1' });
    p.finishPayout(payout.ref, 'failed');
    expect(p.recipientBalance(landlord.accountId)).toBe(WORKED_DEAL.landlordReceives);
    expect((await p.listTransactions('2026-12-14')).map((x) => x.kind)).toEqual(['collection', 'fee', 'transfer', 'payout', 'fee']);
  });
  it('returns the first result for a repeated key and rejects a changed body', async () => {
    const p = new FakePaymentPartner({ clock });
    const first = await collect(p);
    expect(await collect(p)).toEqual(first);
    await expect(collect(p, 'k1', naira(1))).rejects.toMatchObject({ kind: 'rejected' });
  });
  it('can time out after succeeding, so callers must look before resending', async () => {
    const p = new FakePaymentPartner({ clock });
    p.topUp(naira(100));
    const r = await p.createRecipient({ userId: 'u', bankCode: '058', accountNumber: '0123456789' });
    const send = { dealRef: 'd', transfers: [{ recipientAccountId: r.accountId, amount: naira(100) }], idempotencyKey: 'x' };
    p.timeoutAfterSuccess.add('release');
    await expect(p.release(send)).rejects.toMatchObject({ kind: 'timeout', outcomeUnknown: true });
    expect(await p.findTransfer('x')).toMatchObject({ amount: naira(100) });
    await p.release(send);
    expect(p.recipientBalance(r.accountId)).toBe(naira(100)); // once, not twice
  });
  it('delivers webhooks late, twice, out of order or badly signed', async () => {
    const p = new FakePaymentPartner({ clock });
    const { ref } = await collect(p);
    p.startPaying(ref);
    p.confirmPayment(ref, { amount: kobo(5), nameMatch: false });
    const deliveries = p.takeDeliveries({ reverse: true, duplicate: true });
    expect(deliveries.map((d) => d.type)).toEqual(['collection.confirmed', 'collection.confirmed', 'collection.processing', 'collection.processing']);
    const parsed = p.verifyWebhook(deliveries[0]!.raw, deliveries[0]!.headers);
    expect(parsed.eventId).toBe(deliveries[1]!.eventId);
    expect(PARTNER_EVENTS['collection.confirmed'].parse(parsed.data)).toMatchObject({ amount_received: 5, payer_name_match: false });
    expect(p.takeDeliveries()).toEqual([]);
    p.failPayment(ref);
    const [forged] = p.takeDeliveries({ badSignature: true });
    expect(() => p.verifyWebhook(forged!.raw, forged!.headers)).toThrow('bad_signature');
    p.returnPayment(ref);
    const [old] = p.takeDeliveries({ stale: true });
    expect(() => p.verifyWebhook(old!.raw, old!.headers)).toThrow('stale');
    expect(await p.getCollection(ref)).toMatchObject({ status: 'returned' });
  });
  it('refunds from the balance and gives it back if the refund fails', async () => {
    const p = new FakePaymentPartner({ clock });
    const { ref } = await collect(p, 'k', naira(1000));
    p.confirmPayment(ref);
    p.topUp(naira(1000));
    const before = (await p.getBalance()).available;
    const r = await p.refund({ paymentRef: ref, amount: naira(1000), idempotencyKey: 'f' });
    p.finishRefund(r.ref, 'failed');
    expect((await p.getBalance()).available).toBe(before);
    await expect(p.refund({ paymentRef: 'nope', amount: naira(1), idempotencyKey: 'g' })).rejects.toThrow();
  });
});

describe('other fakes', () => {
  it('behave like providers', async () => {
    const sms = new FakeSms(clock);
    await sms.send({ to: '+234', body: 'hi', idempotencyKey: 'a' });
    expect(await sms.send({ to: '+234', body: 'hi', idempotencyKey: 'a' })).toEqual({ ref: 'sms_1' });
    await sms.sendVoiceOtp({ to: '+234', code: '123456', idempotencyKey: 'b' });
    expect(sms.sent.map((s) => s.kind)).toEqual(['sms', 'voice']);
    const identity = new FakeIdentity(clock);
    const { ref } = await identity.startSession({ userId: 'u', idType: 'nin', firstName: 'A', lastName: 'B' });
    const done = identity.result(ref, 'approved', 'A B');
    expect(identity.verifyWebhook(done.raw, done.headers).type).toBe('identity.approved');
    expect((await identity.startSelfieMatch({ userId: 'u', originalRef: ref })).ref).toBe('idv_2');
    const push = new FakePush();
    push.invalid.add('dead');
    expect((await push.send([{ token: 'dead', title: '', body: '', data: {} }, { token: 'ok', title: '', body: '', data: {} }])).map((x) => x.error)).toEqual(['invalid_token', undefined]);
    expect(await push.receipts(['t'])).toEqual({ t: 'ok' });
    const email = new FakeEmail();
    await email.send({ to: 'a@example.com', template: 't', data: {}, idempotencyKey: 'e' });
    expect(email.sent.size).toBe(1);
    expect(await new FakeMaps().geocode('unknown road')).toBeNull();
    expect((await new FakeMaps().nearby({ lat: 0, lng: 0 })).length).toBeGreaterThan(0);
    expect((await new FakeVideo(clock).directUpload({ mediaId: 'm' })).ref).toBe('vid_m');
    const voice = new FakeVoice(clock);
    await voice.connect({ from: 'a', to: 'b', idempotencyKey: 'c' });
    expect(voice.calls.size).toBe(1);
    const raw = Buffer.from('not json');
    expect(() => voice.verifyWebhook(raw, signWebhook('fake-voice-secret', raw, clock.now()))).toThrow('malformed');
  });
});

import { eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { schema } from '../../src/platform/db/index.js';
import { kobo } from '../../src/platform/money/index.js';
import { newPhone } from '../helpers/people.js';
import { usePayments } from '../helpers/payments.js';

const m = usePayments();
const { h, p, ok } = m;
const TOTAL = 250_000_000;
const PAST_PAY_BY = '2026-12-16T09:01:00Z'; // 36 hours and more after approval

describe('starting', () => {
  it('[AT Payment][FR-11.1][T10] gives an account for the exact total of the agreed terms, open until pay-by', async () => {
    const r = await m.directPayable();
    const sent = await ok(m.pay(r));
    expect(sent).toMatchObject({ status: 'awaiting_transfer', money_status: 'none', amount: { amount: TOTAL }, checkout_url: null, message: null });
    expect(sent.pay_before.at).toBe((await m.deal(r.dealId)).payBy!.toISOString());
    expect(await m.status(r.dealId)).toBe('PAYMENT_PROCESSING');
    const card = await m.directPayable();
    expect(await ok(m.pay(card, { body: { method: 'card' } }))).toMatchObject({ bank_account: null, checkout_url: expect.any(String) });
  });
  it('[R7][ERR TERMS_CHANGED] an old version can’t be paid, and the client can’t send an amount', async () => {
    const r = await m.directPayable();
    expect((await m.pay(r, { body: { terms_version: 2 } })).code).toBe('TERMS_CHANGED');
    expect((await m.pay(r, { body: { amount: 1 } })).code).toBe('VALIDATION_FAILED');
    expect(await m.payment(r.dealId)).toBeUndefined();
  });
  it('[FR-11.1] needs a confirmed visit first, so nobody pays for an address they can’t see (G-37)', async () => {
    const r = await m.agreed((async () => { const x = await m.pending(); await m.account(x.owner.id); return x; })());
    expect((await m.pay(r)).body.error.details.fields).toEqual({ inspection: 'required' });
  });
  it('[E22][ERR PARTNER_UNAVAILABLE] a partner that is down leaves nothing behind', async () => {
    const r = await m.directPayable();
    h.partner.unavailable.add('createCollection');
    expect(await m.pay(r)).toMatchObject({ status: 503, code: 'PARTNER_UNAVAILABLE' });
    expect([await m.status(r.dealId), await m.payment(r.dealId)]).toEqual(['AWAITING_PAYMENT', undefined]);
    m.partnerIsBack();
    await ok(m.pay(r));
  });
  it('[R18] an answer lost after the account was made is looked up, not asked for again', async () => {
    const r = await m.directPayable();
    const before = h.partner.moves.length;
    h.partner.timeoutAfterSuccess.add('createCollection');
    await ok(m.pay(r));
    h.partner.timeoutAfterSuccess.clear();
    expect(m.moves(before)).toEqual(['createCollection']);
  });
  it('[R18] a start that died before it was saved goes on with the same account', async () => {
    const r = await m.directPayable();
    const before = h.partner.moves.length;
    h.partner.timeoutAfterSuccess.add('createCollection');
    const find = h.partner.findCollection;
    h.partner.findCollection = async () => { throw m.lost; };
    expect((await m.pay(r)).code).toBe('PARTNER_UNAVAILABLE');
    expect([(await m.payment(r.dealId)).status, await m.status(r.dealId)]).toEqual(['reserved', 'AWAITING_PAYMENT']);
    h.partner.findCollection = find; m.partnerIsBack();
    await ok(m.pay(r));
    expect(m.moves(before)).toEqual(['createCollection']);
  });
  it('[T10] a double tap starts one payment', async () => {
    const r = await m.directPayable();
    const answers = await Promise.all([m.pay(r), m.pay(r)]);
    expect(answers.filter((a) => a.status === 201).length).toBeGreaterThanOrEqual(1);
    expect(await m.db().select().from(schema.payments).where(eq(schema.payments.dealId, r.dealId))).toHaveLength(1);
  });
  it('[ERR MAINTENANCE][R28] nothing starts while payments are paused', async () => {
    const r = await m.directPayable();
    const id = crypto.randomUUID();
    await m.db().insert(schema.systemWindows).values({ id, status: 'payments_paused', startsAt: h.clock.now(), reason: 'test' });
    expect((await m.pay(r)).code).toBe('MAINTENANCE');
    await m.db().delete(schema.systemWindows).where(eq(schema.systemWindows.id, id));
    expect(await m.payment(r.dealId)).toBeUndefined();
  });
  it('live collection stays shut while the custody question is open', async () => {
    const r = await m.directPayable();
    const custody = h.ctx.openPolicies.custody;
    const real = custody.liveCollectionAllowed;
    custody.liveCollectionAllowed = async () => ({ allowed: false, reason: 'custody_unconfirmed' });
    expect((await m.pay(r)).code).toBe('PARTNER_UNAVAILABLE');
    custody.liveCollectionAllowed = real;
    expect(await m.payment(r.dealId)).toBeUndefined();
  });
});

describe('confirming', () => {
  it('[AT Payment][T12][R5][FR-11.4] funds the deal, posts it to its own account, issues a receipt and tells everyone', async () => {
    const r = await m.funded(m.withAgentPayable());
    const pay = await m.payment(r.dealId);
    expect([pay.status, await m.held(r.dealId)]).toEqual(['confirmed', 278_800_000]);
    const view = await ok(p.get(`/v1/payments/${pay.id}`, r.renter.token));
    expect(view).toMatchObject({ status: 'confirmed', money_status: 'held', bank_account: null });
    const receipt = await ok(p.get(`/v1/receipts/${view.receipt_id}`, r.renter.token));
    expect(receipt).toMatchObject({ kind: 'payment', total: { amount: 278_800_000 } });
    expect((receipt.lines as { code: string }[]).map((l) => l.code).sort()).toEqual(['agent_commission', 'annual_rent', 'caution_deposit', 'renter_service_fee']);
    const [event] = await m.events('payment.confirmed', pay.id);
    expect([...event!.audience].sort()).toEqual([r.renter.id, r.owner.id, r.agent!.id].sort());
  });
  it('[AT Phone reveal][FR-9.11][R10] phone numbers appear only once the payment is confirmed', async () => {
    const r = await m.withAgentPayable();
    for (const u of [r.renter, r.owner, r.agent!]) { const { enc, hash } = await h.ctx.crypto.encryptPhone(newPhone()); await m.db().update(schema.users).set({ phoneEnc: enc, phoneHash: hash }).where(eq(schema.users.id, u.id)); }
    const phones = async (token: string) => JSON.stringify(await m.view(r.dealId, token)).match(/\+234\d{10}/g) ?? [];
    await m.started(r);
    for (const u of [r.renter, r.owner, r.agent!]) expect(await phones(u.token)).toEqual([]);
    h.partner.confirmPayment((await m.payment(r.dealId)).partnerRef!);
    await m.deliver();
    for (const u of [r.renter, r.owner, r.agent!]) expect(new Set(await phones(u.token)).size).toBeGreaterThanOrEqual(2);
  });
  it('[E4] repeats and events in the wrong order change nothing', async () => {
    const r = await m.directPayable();
    const ref = await m.started(r);
    h.partner.startPaying(ref);
    h.partner.confirmPayment(ref);
    const sent = h.partner.takeDeliveries().reverse(); // confirmed first, processing after it
    for (const w of [...sent, ...sent]) expect((await p.webhook('/webhooks/payments', w)).statusCode).toBe(200);
    await m.drain();
    expect([await m.status(r.dealId), await m.held(r.dealId)]).toEqual(['FUNDED', TOTAL]);
    expect(await m.events('payment.confirmed', (await m.payment(r.dealId)).id)).toHaveLength(1);
  });
  it('[E4] an event is only a hint: the partner’s own answer decides', async () => {
    const r = await m.directPayable();
    const ref = await m.started(r);
    h.partner.confirmPayment(ref);
    const get = h.partner.getCollection.bind(h.partner);
    h.partner.getCollection = async (x) => ({ ...(await get(x)), status: 'awaiting_transfer', amountReceived: null });
    await m.deliver();
    expect(await m.status(r.dealId)).toBe('PAYMENT_PROCESSING');
    h.partner.getCollection = get;
  });
  it('[R24] a bad signature is refused, and a forged event can’t use up a real one’s ID (G-17)', async () => {
    const r = await m.directPayable();
    h.partner.confirmPayment(await m.started(r));
    const [real] = h.partner.takeDeliveries();
    const forged = { raw: Buffer.from(real!.raw.toString().replace('confirmed', 'returned!')), headers: real!.headers };
    expect((await p.webhook('/webhooks/payments', forged)).statusCode).toBe(401);
    expect((await p.webhook('/webhooks/payments', real!)).statusCode).toBe(200);
    await m.drain();
    expect(await m.status(r.dealId)).toBe('FUNDED');
  });
  it('[E3][G-08] money already on its way at pay-by keeps the home, and is accepted when it lands', async () => {
    const r = await m.directPayable();
    const ref = await m.started(r);
    h.partner.startPaying(ref);
    await m.deliver();
    h.clock.set(PAST_PAY_BY);
    await m.s().collections.expireDue();
    expect([await m.status(r.dealId), await m.listing(r.id)]).toEqual(['PAYMENT_PROCESSING', 'on_hold']);
    h.partner.confirmPayment(ref);
    await m.deliver();
    expect(await m.status(r.dealId)).toBe('FUNDED');
  });
});

/** Everything that arrived is on a row of its own, off the deal, and has gone back whole. */
const sentBack = async (dealId: string, amount: number, reason: string) => {
  const [row] = await m.unmatched(dealId);
  expect(row).toMatchObject({ amount, failureReason: reason });
  expect(await m.s().ledger.balance(`suspense:payment:${row!.id}`)).toBe(amount);
  await m.bankRefunds();
  expect(await m.s().ledger.balance(`suspense:payment:${row!.id}`)).toBe(0);
  expect((await m.refunds(dealId)).map((x) => [x.amount, x.status, x.reason])).toEqual([[amount, 'succeeded', reason]]);
};
describe('money that doesn’t fit', () => {
  it('[E1][T13][R15] a wrong amount goes back whole and the renter can try again', async () => {
    const r = await m.directPayable();
    h.partner.confirmPayment(await m.started(r), { amount: kobo(100) });
    await m.deliver();
    expect([await m.status(r.dealId), await m.held(r.dealId)]).toEqual(['AWAITING_PAYMENT', 0]);
    await sentBack(r.dealId, 100, 'wrong_amount');
    await m.funded(r);
  });
  it('[E2][FR-11.5] a second payment goes back, and the deal keeps the first', async () => {
    const r = await m.funded(m.directPayable());
    h.partner.payAgain((await m.payment(r.dealId)).partnerRef!);
    await m.deliver();
    await sentBack(r.dealId, TOTAL, 'duplicate');
    expect([await m.status(r.dealId), await m.held(r.dealId)]).toEqual(['FUNDED', TOTAL]);
  });
  it('[E3][T14] money after the deal has expired goes back and the state stays', async () => {
    const r = await m.directPayable();
    const ref = await m.started(r);
    h.clock.set(PAST_PAY_BY);
    await m.s().collections.expireDue();
    expect([await m.status(r.dealId), await m.listing(r.id), (await m.payment(r.dealId)).status]).toEqual(['PAYMENT_EXPIRED', 'live', 'expired']);
    h.partner.confirmPayment(ref);
    await m.deliver();
    await sentBack(r.dealId, TOTAL, 'late');
    expect(await m.status(r.dealId)).toBe('PAYMENT_EXPIRED');
  });
  it('[E5][T13] another person’s name goes back, with the reason', async () => {
    const r = await m.directPayable();
    h.partner.confirmPayment(await m.started(r), { payerName: 'Somebody Else', nameMatch: false });
    await m.deliver();
    expect(await m.status(r.dealId)).toBe('AWAITING_PAYMENT');
    expect((await m.payment(r.dealId)).failureReason).toBe('name_mismatch');
    await sentBack(r.dealId, TOTAL, 'name_mismatch');
  });
  it('[E5] no answer about the name counts as no', async () => {
    const r = await m.directPayable();
    h.partner.confirmPayment(await m.started(r), { nameMatch: null, payerName: 'Bola' });
    await m.deliver();
    expect(await m.status(r.dealId)).toBe('AWAITING_PAYMENT');
  });
  it('money from an unknown payment is kept apart and sent back (J8, J9)', async () => {
    const ref = h.partner.strayPayment(kobo(5_000));
    await m.deliver();
    const [row] = await m.db().select().from(schema.payments).where(eq(schema.payments.partnerRef, ref));
    expect(row).toMatchObject({ purpose: 'unmatched', payerId: null, dealId: null, amount: 5_000 });
    await m.bankRefunds();
    expect(await m.s().ledger.balance(`suspense:payment:${row!.id}`)).toBe(0);
  });
});

describe('waiting', () => {
  it('[T11] an agreed deal nobody pays for ends at pay-by and frees the home', async () => {
    const r = await m.directPayable();
    h.clock.set(PAST_PAY_BY);
    await m.s().collections.expireDue();
    expect([await m.status(r.dealId), await m.listing(r.id)]).toEqual(['PAYMENT_EXPIRED', 'live']);
  });
  it('[T13][FR-11.3] a failed payment before pay-by can be tried again; [T14] after it, the deal ends', async () => {
    const r = await m.directPayable();
    h.partner.failPayment(await m.started(r));
    await m.deliver();
    expect(await m.status(r.dealId)).toBe('AWAITING_PAYMENT');
    const ref = await m.started(r);
    h.partner.startPaying(ref);
    await m.deliver();
    h.clock.set(PAST_PAY_BY);
    h.partner.returnPayment(ref);
    await m.deliver();
    expect([await m.status(r.dealId), await m.listing(r.id)]).toEqual(['PAYMENT_EXPIRED', 'live']);
  });
  it('[E23][R28] an outage moves pay-by by its own length', async () => {
    const r = await m.directPayable();
    const id = crypto.randomUUID();
    await m.db().insert(schema.systemWindows).values({ id, status: 'maintenance', startsAt: new Date('2026-12-15T20:00:00Z'), endedAt: new Date('2026-12-16T00:00:00Z'), reason: 'test' });
    h.clock.set('2026-12-16T00:30:00Z'); // past the first deadline at 21:00, before the new one at 01:00
    await m.s().collections.expireDue();
    expect(await m.status(r.dealId)).toBe('AWAITING_PAYMENT');
    h.clock.set(PAST_PAY_BY);
    await m.s().collections.expireDue();
    expect(await m.status(r.dealId)).toBe('PAYMENT_EXPIRED');
    await m.db().delete(schema.systemWindows).where(eq(schema.systemWindows.id, id));
  });
  it('[FR-11.2][FR-11.3] a slow payment says so at 15 minutes, tells the renter once at an hour and finance once at two', async () => {
    const r = await m.directPayable();
    const ref = await m.started(r);
    h.partner.startPaying(ref);
    await m.deliver();
    const { id } = await m.payment(r.dealId);
    const message = async () => (await ok(p.get(`/v1/payments/${id}`, r.renter.token))).message as string | null;
    const alerts = async () => /reason="payment_stuck"\} (\d+)/.exec(await h.ctx.telemetry.registry.metrics())?.[1] ?? '0';
    const at = async (minutes: number) => { h.clock.set(new Date(Date.parse('2026-12-14T09:00:00Z') + minutes * 60_000)); await m.s().collections.pollStuck(); };
    expect(await message()).toBeNull();
    await at(16);
    expect(await message()).toBe('Checking with your bank. Do not pay again.');
    expect(await m.events('payment.delayed', id)).toHaveLength(0);
    const before = Number(await alerts());
    for (const minutes of [61, 71, 121, 131]) await at(minutes);
    expect(await m.events('payment.delayed', id)).toHaveLength(1);
    expect(Number(await alerts()) - before).toBe(1);
  });
  it('[E22][FR-11.2] a lost webhook is found by asking, after a day of the partner being down too', async () => {
    const r = await m.directPayable();
    h.partner.confirmPayment(await m.started(r));
    h.partner.takeDeliveries(); // never arrives
    h.partner.unavailable.add('getCollection');
    h.clock.set('2026-12-15T08:00:00Z');
    await m.s().collections.pollStuck();
    expect(await m.status(r.dealId)).toBe('PAYMENT_PROCESSING');
    m.partnerIsBack();
    await m.s().collections.pollStuck();
    expect(await m.status(r.dealId)).toBe('FUNDED');
  });
  it('[G-09] when the partner can’t be asked at pay-by, nothing is decided', async () => {
    const r = await m.directPayable();
    await m.started(r);
    h.clock.set(PAST_PAY_BY);
    h.partner.unavailable.add('getCollection');
    await m.s().collections.expireDue();
    expect(await m.status(r.dealId)).toBe('PAYMENT_PROCESSING');
  });
  it('[E13][ERR LISTING_HELD] while one renter pays, another can’t get as far as an account', async () => {
    const first = await m.pending();
    const second = await m.priced({ ...first, ...(await m.asked({ id: first.id })) });
    await m.payable(first);
    await m.started(first);
    expect((await m.answer(second.dealId, 1, 'approve', first.owner.token)).code).toBe('LISTING_HELD');
    expect((await m.pay(second)).status).toBe(409);
    expect(await m.payment(second.dealId)).toBeUndefined();
  });
});

describe('passes, disputes and reports', () => {
  const pass = async (key = crypto.randomUUID()) => {
    const u = await m.user('renter');
    const sourceId = crypto.randomUUID();
    await m.db().insert(schema.passPurchases).values({ id: sourceId, userId: u.id, product: 'renter_priority', price: kobo(1_000_000), vat: kobo(75_000), status: 'pending' });
    const i = { purpose: 'pass' as const, sourceId, payerId: u.id, amount: kobo(1_075_000), method: 'bank_transfer' as const, expiresAt: new Date(h.clock.now().getTime() + 30 * 60_000), idempotencyKey: key };
    const sent = await h.ctx.ports.payments.startCollection(i);
    return { u, i, id: sent.paymentId, ref: (await m.s().store.payment(sent.paymentId))!.partnerRef! };
  };
  it('a pass is Kribb’s own income, with its VAT apart (J11)', async () => {
    const x = await pass();
    expect((await h.ctx.ports.payments.startCollection(x.i)).paymentId).toBe(x.id); // the same key, the same payment
    h.partner.confirmPayment(x.ref);
    await m.deliver();
    const { rows } = await m.db().execute<{ account: string; amount: string }>(sql`SELECT account, amount FROM money.ledger_entries WHERE payment_id = ${x.id} ORDER BY id`);
    expect(rows.map((r) => [r.account, Number(r.amount)])).toEqual([['partner:balance', 1_075_000], ['revenue:passes', 1_000_000], ['vat:passes', 75_000]]);
    expect((await m.events('payment.confirmed', x.id))[0]!.payload).toMatchObject({ purpose: 'pass', source_id: x.i.sourceId });
    expect((await ok(p.get('/v1/me/payments', x.u.token))).data[0]).toMatchObject({ purpose: 'pass', receipt_id: expect.any(String) });
  });
  it('[E28] a pass account closes after 30 minutes, and later money goes back', async () => {
    const x = await pass();
    h.clock.advance(31 * 60_000);
    await m.s().collections.expireDue();
    expect((await m.s().store.payment(x.id))!.status).toBe('expired');
    h.partner.confirmPayment(x.ref);
    await m.deliver();
    await m.bankRefunds();
    const [back] = await m.db().select().from(schema.payments).where(eq(schema.payments.originPaymentId, x.id));
    expect(await m.s().ledger.balance(`suspense:payment:${back!.id}`)).toBe(0);
    expect(await m.events('payment.confirmed', x.id)).toHaveLength(0);
  });
  it('a card dispute opens a payment case and moves no money', async () => {
    const r = await m.funded(m.directPayable());
    h.partner.disputeCard((await m.payment(r.dealId)).partnerRef!);
    await m.deliver();
    expect([h.world.cases.get(r.dealId)?.kind, await m.held(r.dealId)]).toEqual(['payment', TOTAL]);
  });
  it('[FR-11.6] a renter reports a problem; someone else can’t', async () => {
    const r = await m.funded(m.directPayable());
    const { id } = await m.payment(r.dealId);
    await ok(p.post(`/v1/payments/${id}/reports`, { reason: 'paid_twice', details: 'Two alerts from my bank' }, r.renter.token));
    expect((await p.post(`/v1/payments/${id}/reports`, { reason: 'other' }, (await m.user('renter')).token)).code).toBe('NOT_FOUND');
    expect(await m.db().select().from(schema.paymentReports).where(eq(schema.paymentReports.paymentId, id))).toHaveLength(1);
  });
  it('[R24] the stored event has no payer name in it', async () => {
    const r = await m.directPayable();
    h.partner.confirmPayment(await m.started(r), { payerName: 'Chidi Secret Okafor' });
    await m.deliver();
    const { rows } = await m.db().execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM money.partner_events WHERE payload::text LIKE '%Secret%'`);
    expect(rows[0]!.n).toBe(0);
  });
});

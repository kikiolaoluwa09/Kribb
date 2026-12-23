import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { schema } from '../../src/platform/db/index.js';
import { HOURS } from '../clock.js';
import { newPhone } from '../helpers/people.js';
import { usePayments } from '../helpers/payments.js';

const m = usePayments();
const { h, p, ok } = m;
const FRESH = { 'x-step-up-token': 'fresh' };
const NUMBER = '0123456789';
const landlord = async () => {
  const u = await m.landlord();
  const { enc, hash } = await h.ctx.crypto.encryptPhone(newPhone());
  await m.db().update(schema.users).set({ firstName: 'Ada', lastName: 'Obi', phoneEnc: enc, phoneHash: hash }).where(eq(schema.users.id, u.id));
  h.partner.resolveAccountName = async () => 'OBI ADA CHIOMA';
  return u;
};
const add = (token: string, number = NUMBER, headers: Record<string, string> = FRESH) => p.post('/v1/me/payout-accounts', { bank_code: '058', account_number: number }, token, { headers });

describe('payout accounts', () => {
  it('[AT Payout account change][R17][G-27] the new account starts 48 hours later to the minute; the old one is paid until then', async () => {
    const u = await landlord();
    const old = await m.account(u.id);
    h.clock.set('2027-01-04T08:12:00Z'); // Monday 09:12 in Lagos
    const added = await ok(add(u.token));
    expect(added).toMatchObject({ status: 'security_wait', last4: '6789', can_stop: true, active_from: { at: '2027-01-06T08:12:00.000Z' } });
    const active = async () => (await h.ctx.db.tx((tx) => m.s().accounts.active(u.id, tx)))!.id;
    h.clock.set('2027-01-06T08:11:00Z');
    expect(await active()).toBe(old);
    h.clock.set('2027-01-06T08:12:00Z');
    expect(await active()).toBe(added.id);
    const { data } = await ok(p.get('/v1/me/payout-accounts', u.token));
    expect(data).toMatchObject([{ id: added.id, status: 'active' }]); // and only that one
  });
  it('[AT Payout account change][R17] “Stop this change” removes it, signs out every device and locks sign-in', async () => {
    const u = await landlord();
    const added = await ok(add(u.token));
    await m.drain();
    expect((await ok(p.post(`/v1/me/payout-accounts/${added.id}/stop`, {}, u.token))).status).toBe('stopped');
    h.clock.advance(49 * HOURS);
    await m.s().accounts.activateAll();
    expect(await h.ctx.ports.payoutAccounts.hasActive(u.id)).toBe(false);
    expect((await m.db().select().from(schema.users).where(eq(schema.users.id, u.id)))[0]!.status).not.toBe('active');
    expect((await m.events('security.case_needed', u.id))[0]!.payload).toMatchObject({ reason: 'payout_account_stopped' });
  });
  it('[ERR NAME_MISMATCH][R17] another person’s account is refused and never paid', async () => {
    const u = await landlord();
    h.partner.resolveAccountName = async () => 'BOLA ADE';
    expect((await add(u.token)).code).toBe('NAME_MISMATCH');
    h.clock.advance(72 * HOURS);
    await m.s().accounts.activateAll();
    expect(await h.ctx.ports.payoutAccounts.hasActive(u.id)).toBe(false);
  });
  it('[ERR STEP_UP_REQUIRED][R17] needs a fresh code, and is frozen after a number change', async () => {
    const u = await landlord();
    expect((await add(u.token, NUMBER, {})).code).toBe('STEP_UP_REQUIRED');
    await h.ctx.ports.payoutAccounts.freezeChanges(u.id, new Date(h.clock.now().getTime() + 72 * HOURS), 'number_changed');
    expect((await add(u.token)).code).toBe('STATE_CHANGED');
    h.clock.advance(73 * HOURS);
    await ok(add(u.token));
  });
  it('[R24] the full number is stored nowhere, and the owner is told by text and email', async () => {
    const u = await landlord();
    const sent = h.sms.sent.length;
    const emails: object[] = [];
    h.ctx.bindPort('comms', { sendTransactionalEmail: async (i) => { emails.push(i); } });
    const { id } = await ok(add(u.token));
    await m.s().accounts.warnOwner(id);
    expect([h.sms.sent.length - sent, emails]).toMatchObject([1, [{ userId: u.id, template: 'payout_account_added', data: { last4: '6789' } }]]);
    expect(h.sms.sent.at(-1)!.body).not.toContain(NUMBER);
    const { rows } = await m.db().execute<{ n: number }>(sql`SELECT (
      (SELECT count(*) FROM money.payout_accounts x WHERE x::text LIKE ${`%${NUMBER}%`}) + (SELECT count(*) FROM ops.audit_log x WHERE x::text LIKE ${`%${NUMBER}%`}) +
      (SELECT count(*) FROM ops.domain_events x WHERE x::text LIKE ${`%${NUMBER}%`}) + (SELECT count(*) FROM ops.idempotency_keys x WHERE x::text LIKE ${`%${NUMBER}%`}))::int AS n`);
    expect(rows[0]!.n).toBe(0);
  });
  it('[R17] two accounts added together leave one waiting', async () => {
    const u = await landlord();
    await Promise.all([add(u.token), add(u.token, '9876543210')]);
    const waiting = await m.db().select().from(schema.payoutAccounts).where(and(eq(schema.payoutAccounts.userId, u.id), eq(schema.payoutAccounts.status, 'security_wait')));
    expect(waiting).toHaveLength(1);
  });
});

describe('what people see of their money', () => {
  it('[FR-13.5] income and earnings add up, and say what is still to come', async () => {
    const r = await m.funded(m.withAgentPayable());
    expect(await ok(p.get('/v1/me/income', r.owner.token))).toMatchObject({ waiting: [{ amount: { amount: 246_400_000 }, money_status: 'held' }], received_this_year: { amount: 0 }, payouts: [] });
    expect(await ok(p.get('/v1/me/earnings', r.agent!.token))).toMatchObject({ still_to_come: { amount: 24_000_000 }, released: { amount: 0 } });
    h.clock.set('2027-01-15T08:00:00Z'); await m.s().due.startDue();
    await ok(m.confirm(r, 'renter')); await ok(m.confirm(r, 'owner')); await m.drain();
    expect(await ok(p.get('/v1/me/income', r.owner.token))).toMatchObject({ waiting: [], on_its_way: { amount: 246_400_000 }, received_this_year: { amount: 0 } });
    await m.bankPays();
    const income = await ok(p.get('/v1/me/income', r.owner.token));
    expect(income).toMatchObject({ on_its_way: { amount: 0 }, received_this_year: { amount: 246_400_000 }, deposits_held: { amount: 10_000_000 }, payouts: [{ status: 'paid' }] });
    expect(income.by_month).toHaveLength(12);
    expect(income.by_month[11]).toMatchObject({ month: '2027-01', amount: { amount: 246_400_000 } });
    expect(await ok(p.get('/v1/me/earnings?period=year', r.agent!.token))).toMatchObject({ released: { amount: 24_000_000 }, still_to_come: { amount: 0 } });
  });
  it('[R2] nothing anyone reads calls it a balance or a wallet, or offers a withdrawal', async () => {
    const r = await m.funded(m.withAgentPayable());
    const pay = await m.payment(r.dealId);
    const pages = [p.get(`/v1/payments/${pay.id}`, r.renter.token), p.get('/v1/me/income', r.owner.token), p.get('/v1/me/earnings', r.agent!.token)];
    for (const page of await Promise.all(pages)) expect(JSON.stringify(page.body)).not.toMatch(/balance|wallet|withdraw|protected|never holds/i);
  });
  it('receipts and statements come as files, for their owner only', async () => {
    const r = await m.settledDeal(m.directPayable());
    const [payout] = await m.payouts(r.dealId);
    const { receipt_id } = await ok(p.get(`/v1/payouts/${payout!.id}`, r.owner.token));
    const pdf = (token: string) => h.app.inject({ method: 'GET', url: `/v1/receipts/${receipt_id}.pdf`, headers: { authorization: `Bearer ${token}` } });
    const mine = await pdf(r.owner.token);
    expect([mine.statusCode, mine.headers['content-type'], mine.rawPayload.subarray(0, 5).toString()]).toEqual([200, 'application/pdf', '%PDF-']);
    expect((await pdf(r.renter.token)).statusCode).toBe(404);
    for (const format of ['csv', 'pdf']) expect((await ok(p.post('/v1/me/statements', { from: '2027-01-01', to: '2027-01-31', format }, r.owner.token))).url).toMatch(/^https?:/);
    expect((await p.post('/v1/me/statements', { from: '2027-01-31', to: '2027-01-01', format: 'csv' }, r.owner.token)).code).toBe('VALIDATION_FAILED');
  });
});

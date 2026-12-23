import { eq } from 'drizzle-orm';
import { schema } from '../../src/platform/db/index.js';
import { contractTests } from '../helpers/contract.js';
import { newPhone } from '../helpers/people.js';
import { usePayments } from '../helpers/payments.js';

const m = usePayments();
const { h, p, ok } = m;
const token = async (role: 'renter' | 'landlord' | 'agent') => (await m.user(role)).token;
const headers = { 'x-step-up-token': 'fresh' };
const body = { bank_code: '058', account_number: '0123456789' };
const landlord = async () => {
  const u = await m.landlord();
  const { enc, hash } = await h.ctx.crypto.encryptPhone(newPhone());
  await m.db().update(schema.users).set({ firstName: 'Ada', lastName: 'Obi', phoneEnc: enc, phoneHash: hash }).where(eq(schema.users.id, u.id));
  h.partner.resolveAccountName = async () => 'ADA OBI';
  return u;
};
const waiting = async () => { const u = await landlord(); return { u, url: `/v1/me/payout-accounts/${(await ok(p.post('/v1/me/payout-accounts', body, u.token, { headers }))).id}/stop` }; };
const paid = async () => {
  const r = await m.settledDeal(m.directPayable());
  const id = (await m.payouts(r.dealId))[0]!.id;
  return { r, payout: `/v1/payouts/${id}`, receipt: `/v1/receipts/${(await ok(p.get(`/v1/payouts/${id}`, r.owner.token))).receipt_id}` };
};

contractTests(h, 'GET /v1/me/payout-accounts', {
  method: 'GET',
  happy: async () => ({ url: '/v1/me/payout-accounts', token: (await landlord()).token, status: 200 }),
  wrongRole: async () => ({ url: '/v1/me/payout-accounts', token: await token('renter') }),
});
contractTests(h, 'POST /v1/me/payout-accounts', {
  tags: '[R17]', method: 'POST', idempotent: { otherBody: { ...body, bank_code: '044' } },
  happy: async () => ({ url: '/v1/me/payout-accounts', body, headers, token: (await landlord()).token, status: 201 }),
  wrongRole: async () => ({ url: '/v1/me/payout-accounts', body, headers, token: await token('renter') }),
  invalid: async () => ({ url: '/v1/me/payout-accounts', body: { ...body, account_number: '12' }, headers, token: (await landlord()).token }),
});
contractTests(h, 'POST /v1/me/payout-accounts/{id}/stop', {
  tags: '[AT Payout account change]', method: 'POST', idempotent: 'emptyBody',
  happy: async () => { const { u, url } = await waiting(); return { url, body: {}, token: u.token, status: 200 }; },
  wrongRole: async () => ({ url: (await waiting()).url, body: {}, token: await token('renter') }),
  outsider: async () => ({ url: (await waiting()).url, body: {}, token: await token('landlord'), code: 'NOT_FOUND' }),
  invalid: async () => ({ url: '/v1/me/payout-accounts/x/stop', body: {}, token: await token('landlord') }),
});
contractTests(h, 'GET /v1/payouts/{id}', {
  tags: '[FR-13.5]', method: 'GET',
  happy: async () => { const x = await paid(); return { url: x.payout, token: x.r.owner.token, status: 200 }; },
  wrongRole: async () => { const x = await paid(); return { url: x.payout, token: x.r.renter.token }; },
  outsider: async () => ({ url: (await paid()).payout, token: await token('landlord'), code: 'NOT_FOUND' }),
  invalid: async () => ({ url: '/v1/payouts/x', token: await token('landlord') }),
});
contractTests(h, 'GET /v1/me/income', { method: 'GET', happy: async () => ({ url: '/v1/me/income', token: await token('landlord'), status: 200 }), wrongRole: async () => ({ url: '/v1/me/income', token: await token('agent') }) });
contractTests(h, 'GET /v1/me/earnings', {
  method: 'GET', happy: async () => ({ url: '/v1/me/earnings?period=quarter', token: await token('agent'), status: 200 }), wrongRole: async () => ({ url: '/v1/me/earnings', token: await token('landlord') }),
  invalid: async () => ({ url: '/v1/me/earnings?period=decade', token: await token('agent') }),
});
const dates = { from: '2026-12-01', to: '2026-12-14', format: 'csv' };
contractTests(h, 'POST /v1/me/statements', {
  tags: '[FR-13.5]', method: 'POST', idempotent: { otherBody: { ...dates, format: 'pdf' } },
  happy: async () => ({ url: '/v1/me/statements', body: dates, token: await token('landlord'), status: 201 }),
  wrongRole: async () => ({ url: '/v1/me/statements', body: dates, token: await token('renter') }),
  invalid: async () => ({ url: '/v1/me/statements', body: { ...dates, to: 'soon' }, token: await token('landlord') }),
});
for (const pdf of ['', '.pdf']) {
  contractTests(h, `GET /v1/receipts/{id}${pdf}`, {
    method: 'GET',
    happy: async () => { const x = await paid(); return { url: x.receipt + pdf, token: x.r.owner.token, status: 200 }; },
    outsider: async () => ({ url: (await paid()).receipt + pdf, token: await token('landlord'), code: 'NOT_FOUND' }),
    invalid: async () => ({ url: `/v1/receipts/x${pdf}`, token: await token('landlord') }),
  });
}

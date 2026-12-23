import { schema } from '../../src/platform/db/index.js';
import { newId } from '../../src/platform/ids.js';
import { contractTests } from '../helpers/contract.js';
import { usePayments, type PaidRoom } from '../helpers/payments.js';

const m = usePayments();
const { h, p, ok } = m;
const token = async (role: 'renter' | 'landlord' | 'agent') => (await m.user(role)).token;
const body = { method: 'bank_transfer', terms_version: 1 };
const funded = () => m.funded(m.directPayable());
const paymentUrl = async (r: PaidRoom, more = '') => `/v1/payments/${(await m.payment(r.dealId)).id}${more}`;

contractTests(h, 'POST /v1/deals/{id}/payments', {
  tags: '[AT Payment][T10]', method: 'POST', idempotent: { otherBody: { ...body, method: 'card' } },
  happy: async () => { const r = await m.directPayable(); return { url: `/v1/deals/${r.dealId}/payments`, body, token: r.renter.token, status: 201 }; },
  wrongRole: async () => { const r = await m.directPayable(); return { url: `/v1/deals/${r.dealId}/payments`, body, token: r.owner.token }; },
  outsider: async () => ({ url: `/v1/deals/${(await m.directPayable()).dealId}/payments`, body, token: await token('renter'), code: 'NOT_A_PARTY' }),
  invalid: async () => { const r = await m.directPayable(); return { url: `/v1/deals/${r.dealId}/payments`, body: { ...body, amount: 1 }, token: r.renter.token }; },
});
contractTests(h, 'GET /v1/payments/{id}', {
  method: 'GET',
  happy: async () => { const r = await funded(); return { url: await paymentUrl(r), token: r.renter.token, status: 200 }; },
  wrongRole: async () => { const r = await funded(); return { url: await paymentUrl(r), token: r.owner.token }; },
  outsider: async () => ({ url: await paymentUrl(await funded()), token: await token('renter'), code: 'NOT_FOUND' }),
  invalid: async () => ({ url: '/v1/payments/x', token: await token('renter') }),
});
contractTests(h, 'GET /v1/me/payments', {
  method: 'GET',
  happy: async () => { const r = await funded(); return { url: '/v1/me/payments', token: r.renter.token, status: 200 }; },
  wrongRole: async () => ({ url: '/v1/me/payments', token: await token('agent') }),
  invalid: async () => ({ url: '/v1/me/payments?limit=0', token: await token('renter') }),
});
contractTests(h, 'POST /v1/payments/{id}/reports', {
  tags: '[FR-11.6]', method: 'POST', idempotent: { otherBody: { reason: 'other' } },
  happy: async () => { const r = await funded(); return { url: await paymentUrl(r, '/reports'), body: { reason: 'paid_twice' }, token: r.renter.token, status: 201 }; },
  wrongRole: async () => { const r = await funded(); return { url: await paymentUrl(r, '/reports'), body: { reason: 'other' }, token: r.owner.token }; },
  outsider: async () => ({ url: await paymentUrl(await funded(), '/reports'), body: { reason: 'other' }, token: await token('renter'), code: 'NOT_FOUND' }),
  invalid: async () => { const r = await funded(); return { url: await paymentUrl(r, '/reports'), body: { reason: 'nope' }, token: r.renter.token }; },
});
const confirm = (r: PaidRoom) => `/v1/deals/${r.dealId}/move-in/confirm`;
contractTests(h, 'POST /v1/deals/{id}/move-in/confirm', {
  tags: '[FR-12.1]', method: 'POST', idempotent: 'emptyBody',
  happy: async () => { const r = await m.due(m.directPayable()); return { url: confirm(r), body: {}, token: r.renter.token, status: 200 }; },
  wrongRole: async () => { const r = await m.due(m.withAgentPayable()); return { url: confirm(r), body: {}, token: r.agent!.token }; },
  outsider: async () => ({ url: confirm(await m.due(m.directPayable())), body: {}, token: await token('landlord'), code: 'NOT_A_PARTY' }),
  invalid: async () => { const r = await m.due(m.directPayable()); return { url: confirm(r), body: { on: 'today' }, token: r.renter.token }; },
});
const cancelUrl = (r: PaidRoom, more = '') => `/v1/deals/${r.dealId}/cancellation${more}`;
contractTests(h, 'POST /v1/deals/{id}/cancellation', {
  tags: '[T17]', method: 'POST', idempotent: { otherBody: { reason: 'Another reason' } },
  happy: async () => { const r = await funded(); return { url: cancelUrl(r), body: { reason: 'Plans changed' }, token: r.renter.token, status: 201 }; },
  wrongRole: async () => { const r = await m.funded(m.withAgentPayable()); return { url: cancelUrl(r), body: { reason: 'x' }, token: r.agent!.token }; },
  outsider: async () => ({ url: cancelUrl(await funded()), body: { reason: 'x' }, token: await token('renter'), code: 'NOT_A_PARTY' }),
  invalid: async () => { const r = await funded(); return { url: cancelUrl(r), body: {}, token: r.renter.token }; },
});
const asked = async (what: string) => { const r = await funded(); const c = await ok(p.post(cancelUrl(r), { reason: 'x' }, r.renter.token)); return { r, url: cancelUrl(r, `/${c.id}/${what}`) }; };
for (const what of ['agree', 'decline']) {
  contractTests(h, `POST /v1/deals/{id}/cancellation/{cancellationId}/${what}`, {
    tags: '[T20]', method: 'POST', idempotent: 'emptyBody',
    happy: async () => { const { r, url } = await asked(what); return { url, body: {}, token: r.owner.token, status: 200 }; },
    wrongRole: async () => { const { r, url } = await asked(what); return { url, body: {}, token: r.renter.token }; },
    outsider: async () => ({ url: (await asked(what)).url, body: {}, token: await token('landlord'), code: 'NOT_A_PARTY' }),
    invalid: async () => { const r = await funded(); return { url: cancelUrl(r, `/x/${what}`), body: {}, token: r.owner.token }; },
  });
}

// ── Staff ─────────────────────────────────────────────────────
const finance = async () => (await m.finance()).token;
contractTests(h, 'GET /v1/ops/reconciliation', {
  method: 'GET',
  happy: async () => ({ url: '/v1/ops/reconciliation', token: await finance(), status: 200 }),
  wrongRole: async () => ({ url: '/v1/ops/reconciliation', token: (await m.staff('listing_reviewer')).token }),
  invalid: async () => ({ url: '/v1/ops/reconciliation?status=x', token: await finance() }),
});
const item = async () => {
  const [runId, id] = [newId(), newId()];
  const day = new Date(Date.UTC(2000, 0, 1) + Math.floor(Math.random() * 9_000) * 86_400_000).toISOString().slice(0, 10);
  await m.db().insert(schema.reconciliationRuns).values({ id: runId, forDate: day, status: 'mismatched', totals: {} }).onConflictDoNothing();
  const [run] = await m.db().select({ id: schema.reconciliationRuns.id }).from(schema.reconciliationRuns).limit(1);
  await m.db().insert(schema.reconciliationItems).values({ id, runId: run!.id, kind: 'unknown_at_kribb', ref: id, status: 'open', createdAt: h.clock.now() });
  return `/v1/ops/reconciliation/items/${id}/resolve`;
};
const propose = { action: 'propose', reason: 'Checked', evidence: 'Ticket 1', correction: { kind: 'none' } };
contractTests(h, 'POST /v1/ops/reconciliation/items/{id}/resolve', {
  tags: '[T31]', method: 'POST', idempotent: { otherBody: { ...propose, reason: 'Other' } },
  happy: async () => ({ url: await item(), body: propose, token: await finance(), status: 200 }),
  wrongRole: async () => ({ url: await item(), body: propose, token: (await m.staff('admin')).token }),
  outsider: async () => ({ url: `/v1/ops/reconciliation/items/${newId()}/resolve`, body: propose, token: await finance(), code: 'NOT_FOUND' }),
  invalid: async () => ({ url: await item(), body: { ...propose, correction: { kind: 'float_topup', amount: -1 } }, token: await finance() }),
});

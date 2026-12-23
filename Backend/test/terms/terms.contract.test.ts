import { contractTests } from '../helpers/contract.js';
import { useTerms } from '../helpers/terms.js';

const t = useTerms();
const { h } = t;
const token = async (role: 'renter' | 'landlord' | 'agent') => (await t.user(role)).token;
type Room = Awaited<ReturnType<typeof t.pending>>;
const url = (r: Room, path: string) => `/v1/deals/${r.dealId}/terms${path}`;
/** A landlord's change the renter hasn't answered. */
const changed = async () => { const r = await t.agreed(t.pending()); await t.ok(t.change(r, { annual_rent: 250_000_000 })); await t.ready(r.dealId, 2); return r; };

contractTests(h, 'GET /v1/deals/{id}/terms/{version}', {
  tags: '[R8]', method: 'GET',
  happy: async () => { const r = await t.pending(); return { url: url(r, '/1'), token: r.renter.token, status: 200 }; },
  outsider: async () => ({ url: url(await t.pending(), '/1'), token: await token('renter'), code: 'NOT_A_PARTY' }),
  invalid: async () => { const r = await t.pending(); return { url: url(r, '/0'), token: r.renter.token }; },
});
contractTests(h, 'POST /v1/deals/{id}/terms/{version}/approve', {
  tags: '[T6][R12]', method: 'POST', idempotent: 'emptyBody',
  happy: async () => { const r = await t.pending(); h.world.payoutAccountActive = true; return { url: url(r, '/1/approve'), body: {}, token: r.owner.token, status: 200 }; },
  wrongRole: async () => { const r = await t.pending(); return { url: url(r, '/1/approve'), body: {}, token: r.renter.token }; },
  outsider: async () => ({ url: url(await t.pending(), '/1/approve'), body: {}, token: await token('landlord'), code: 'NOT_A_PARTY' }),
  invalid: async () => { const r = await t.pending(); return { url: url(r, '/1/approve'), body: { amount: 1 }, token: r.owner.token }; },
});
contractTests(h, 'POST /v1/deals/{id}/terms/{version}/reject', {
  tags: '[T7]', method: 'POST', idempotent: 'emptyBody',
  happy: async () => { const r = await t.pending(); return { url: url(r, '/1/reject'), body: {}, token: r.owner.token, status: 200 }; },
  wrongRole: async () => { const r = await t.pending(); return { url: url(r, '/1/reject'), body: {}, token: r.renter.token }; },
  outsider: async () => ({ url: url(await t.pending(), '/1/reject'), body: {}, token: await token('landlord'), code: 'NOT_A_PARTY' }),
  invalid: async () => { const r = await t.pending(); return { url: url(r, '/x/reject'), body: {}, token: r.owner.token }; },
});
contractTests(h, 'POST /v1/deals/{id}/terms/{version}/agree', {
  tags: '[FR-9.10]', method: 'POST', idempotent: 'emptyBody',
  happy: async () => { const r = await t.approved(t.pending()); return { url: url(r, '/1/agree'), body: {}, token: r.renter.token, status: 200 }; },
  wrongRole: async () => { const r = await t.approved(t.pending()); return { url: url(r, '/1/agree'), body: {}, token: r.owner.token }; },
  outsider: async () => ({ url: url(await t.approved(t.pending()), '/1/agree'), body: {}, token: await token('renter'), code: 'NOT_A_PARTY' }),
  invalid: async () => { const r = await t.approved(t.pending()); return { url: url(r, '/1/agree'), body: { total: 1 }, token: r.renter.token }; },
});
contractTests(h, 'POST /v1/deals/{id}/terms/{version}/decline', {
  tags: '[T9]', method: 'POST', idempotent: 'emptyBody',
  happy: async () => { const r = await changed(); return { url: url(r, '/2/decline'), body: {}, token: r.renter.token, status: 200 }; },
  wrongRole: async () => { const r = await changed(); return { url: url(r, '/2/decline'), body: {}, token: r.owner.token }; },
  outsider: async () => ({ url: url(await changed(), '/2/decline'), body: {}, token: await token('renter'), code: 'NOT_A_PARTY' }),
  invalid: async () => { const r = await changed(); return { url: url(r, '/2/decline'), body: { why: 'no' }, token: r.renter.token }; },
});
const proposal = { annual_rent: 230_000_000 };
contractTests(h, 'POST /v1/deals/{id}/terms/proposals', {
  tags: '[E25]', method: 'POST', idempotent: { otherBody: { annual_rent: 220_000_000 } },
  happy: async () => { const r = await t.approved(t.pending()); return { url: url(r, '/proposals'), body: proposal, token: r.renter.token, status: 201 }; },
  wrongRole: async () => { const r = await t.approved(t.pending()); return { url: url(r, '/proposals'), body: proposal, token: r.owner.token }; },
  outsider: async () => ({ url: url(await t.approved(t.pending()), '/proposals'), body: proposal, token: await token('renter'), code: 'NOT_A_PARTY' }),
  // The renter can't touch the deposit (G-11).
  invalid: async () => { const r = await t.approved(t.pending()); return { url: url(r, '/proposals'), body: { ...proposal, caution_deposit: 0 }, token: r.renter.token }; },
});
const change = async (r: Room, who: string, body: object = { annual_rent: 250_000_000 }) => ({ url: url(r, ''), body, token: who, headers: { 'if-match': String((await t.deal(r.dealId)).version) } });
contractTests(h, 'PUT /v1/deals/{id}/terms', {
  tags: '[T8]', method: 'PUT',
  happy: async () => { const r = await t.approved(t.pending()); return { ...(await change(r, r.owner.token)), status: 200 }; },
  wrongRole: async () => { const r = await t.pending(); return change(r, r.renter.token); },
  outsider: async () => ({ ...(await change(await t.pending(), await token('landlord'))), code: 'NOT_A_PARTY' }),
  invalid: async () => { const r = await t.pending(); return change(r, r.owner.token, {}); },
});

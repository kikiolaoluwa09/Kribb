import { contractTests } from '../helpers/contract.js';
import { offerBody, useRooms } from '../helpers/rooms.js';

const t = useRooms();
const { h, p } = t;
const token = async (role: 'renter' | 'landlord' | 'agent') => (await t.user(role)).token;
const home = async () => t.live((await t.landlord()).id);
const question = { kind: 'question', message: 'Is it still free?' };

contractTests(h, 'POST /v1/homes/{id}/deals', {
  method: 'POST', idempotent: { otherBody: { ...question, message: 'Another question' } },
  happy: async () => ({ url: `/v1/homes/${await home()}/deals`, body: question, token: await token('renter'), status: 201 }),
  wrongRole: async () => ({ url: `/v1/homes/${await home()}/deals`, body: question, token: await token('agent') }),
  outsider: async () => ({ url: `/v1/homes/${await t.draft((await t.landlord()).token)}/deals`, body: question, token: await token('renter'), code: 'NOT_FOUND' }),
  invalid: async () => ({ url: `/v1/homes/${await home()}/deals`, body: { kind: 'question', message: '' }, token: await token('renter') }),
});
contractTests(h, 'GET /v1/me/deals', {
  method: 'GET', happy: async () => ({ url: '/v1/me/deals?state=active', token: (await t.direct()).renter.token, status: 200 }), invalid: async () => ({ url: '/v1/me/deals?state=all', token: await token('renter') }),
});
for (const path of ['', '/messages']) {
  contractTests(h, `GET /v1/deals/{id}${path}`, {
    method: 'GET', happy: async () => { const d = await t.direct(); return { url: `/v1/deals/${d.dealId}${path}`, token: d.owner.token, status: 200 }; },
    outsider: async () => ({ url: `/v1/deals/${(await t.direct()).dealId}${path}`, token: await token('renter'), code: 'NOT_A_PARTY' }),
    invalid: async () => ({ url: `/v1/deals/x${path}`, token: await token('renter') }),
  });
}
contractTests(h, 'POST /v1/deals/{id}/messages', {
  method: 'POST', idempotent: { otherBody: { text: 'Something else' } },
  happy: async () => { const d = await t.direct(); return { url: `/v1/deals/${d.dealId}/messages`, body: { text: 'Hello' }, token: d.owner.token, status: 201 }; },
  outsider: async () => ({ url: `/v1/deals/${(await t.direct()).dealId}/messages`, body: { text: 'Hello' }, token: await token('renter'), code: 'NOT_A_PARTY' }),
  invalid: async () => { const d = await t.direct(); return { url: `/v1/deals/${d.dealId}/messages`, body: { text: 'x'.repeat(2_001) }, token: d.owner.token }; },
});
contractTests(h, 'POST /v1/deals/{id}/pass', {
  method: 'POST', idempotent: { otherBody: { reason: 'Too far' } },
  happy: async () => { const d = await t.direct(); return { url: `/v1/deals/${d.dealId}/pass`, body: {}, token: d.renter.token, status: 200 }; },
  wrongRole: async () => { const d = await t.direct(); return { url: `/v1/deals/${d.dealId}/pass`, body: {}, token: d.owner.token }; },
  outsider: async () => ({ url: `/v1/deals/${(await t.direct()).dealId}/pass`, body: {}, token: await token('renter'), code: 'NOT_A_PARTY' }),
  invalid: async () => { const d = await t.direct(); return { url: `/v1/deals/${d.dealId}/pass`, body: { reason: '' }, token: d.renter.token }; },
});
contractTests(h, 'POST /v1/deals/{id}/bids', {
  method: 'POST', idempotent: { otherBody: offerBody(2_200_000) },
  happy: async () => { const d = await t.direct(); return { url: `/v1/deals/${d.dealId}/bids`, body: offerBody(2_300_000), token: d.renter.token, status: 201 }; },
  outsider: async () => ({ url: `/v1/deals/${(await t.direct()).dealId}/bids`, body: offerBody(2_300_000), token: await token('renter'), code: 'NOT_A_PARTY' }),
  invalid: async () => { const d = await t.direct(); return { url: `/v1/deals/${d.dealId}/bids`, body: { ...offerBody(2_300_000), annual_rent: 1.5 }, token: d.renter.token }; },
});
const offered = async () => { const d = await t.direct(); const r = await p.post(`/v1/deals/${d.dealId}/bids`, offerBody(2_300_000), d.renter.token); return { ...d, url: `/v1/deals/${d.dealId}/bids/${r.body.bid.id}` }; };
for (const [action, by, other] of [['accept', 'owner', 'landlord'], ['withdraw', 'renter', 'renter']] as const) {
  contractTests(h, `POST /v1/deals/{id}/bids/{bidId}/${action}`, {
    method: 'POST', idempotent: 'emptyBody',
    happy: async () => { const d = await offered(); return { url: `${d.url}/${action}`, body: {}, token: d[by].token, status: 200 }; },
    outsider: async () => ({ url: `${(await offered()).url}/${action}`, body: {}, token: await token(other), code: 'NOT_A_PARTY' }),
    invalid: async () => { const d = await offered(); return { url: `${d.url}/${action}`, body: { amount: 1 }, token: d[by].token }; },
  });
}

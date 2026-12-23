import { contractTests } from '../helpers/contract.js';
import { WEDNESDAY, useRooms } from '../helpers/rooms.js';

const t = useRooms();
const { h } = t;
const THURSDAY = '2026-12-17T10:00:00.000Z';
const token = async (role: 'renter' | 'landlord' | 'agent') => (await t.user(role)).token;
const deal = async () => { const d = await t.direct(); await t.hours(d.owner.id); return d; };
const asked = async () => { const d = await deal(); return { ...d, visit: await t.visit(d) }; };
const suggested = async () => { const d = await asked(); await t.ok(t.act(d.visit, 'suggest', d.owner.token, { starts_at: [THURSDAY] })); return d; };

contractTests(h, 'GET /v1/homes/{id}/inspection-slots', {
  method: 'GET', happy: async () => { const d = await deal(); return { url: `/v1/homes/${d.id}/inspection-slots`, token: d.renter.token, status: 200 }; },
  wrongRole: async () => ({ url: `/v1/homes/${(await deal()).id}/inspection-slots`, token: await token('agent') }),
  outsider: async () => ({ url: `/v1/homes/${await t.draft((await t.landlord()).token)}/inspection-slots`, token: await token('renter'), code: 'NOT_FOUND' }),
  invalid: async () => { const d = await deal(); return { url: `/v1/homes/${d.id}/inspection-slots?from=2026-12-16&to=2027-02-16`, token: d.renter.token }; },
});
contractTests(h, 'POST /v1/deals/{id}/inspections', {
  method: 'POST', idempotent: { otherBody: { starts_at: THURSDAY } },
  happy: async () => { const d = await deal(); return { url: `/v1/deals/${d.dealId}/inspections`, body: { starts_at: WEDNESDAY }, token: d.renter.token, status: 201 }; },
  wrongRole: async () => { const d = await deal(); return { url: `/v1/deals/${d.dealId}/inspections`, body: { starts_at: WEDNESDAY }, token: d.owner.token }; },
  outsider: async () => ({ url: `/v1/deals/${(await deal()).dealId}/inspections`, body: { starts_at: WEDNESDAY }, token: await token('renter'), code: 'NOT_A_PARTY' }),
  invalid: async () => { const d = await deal(); return { url: `/v1/deals/${d.dealId}/inspections`, body: { starts_at: 'noon' }, token: d.renter.token }; },
});
for (const [action, by, make, body, otherBody] of [
  ['confirm', 'owner', asked, {}, null], ['decline', 'owner', asked, {}, { reason: 'Away' }], ['suggest', 'owner', asked, { starts_at: [THURSDAY] }, { starts_at: ['2026-12-17T12:00:00.000Z'] }],
  ['accept-suggestion', 'renter', suggested, { starts_at: THURSDAY }, { starts_at: WEDNESDAY }], ['reschedule', 'renter', asked, { starts_at: THURSDAY }, { starts_at: '2026-12-17T12:00:00.000Z' }], ['cancel', 'renter', asked, {}, null],
] as const) {
  contractTests(h, `POST /v1/inspections/{id}/${action}`, {
    method: 'POST', idempotent: otherBody ? { otherBody } : 'emptyBody',
    happy: async () => { const d = await make(); return { url: `/v1/inspections/${d.visit}/${action}`, body, token: d[by].token, status: 200 }; },
    ...(['reschedule', 'cancel'].includes(action) ? {} : { wrongRole: async () => { const d = await make(); return { url: `/v1/inspections/${d.visit}/${action}`, body, token: d[by === 'owner' ? 'renter' : 'owner'].token }; } }),
    outsider: async () => ({ url: `/v1/inspections/${(await make()).visit}/${action}`, body, token: await token(by === 'owner' ? 'landlord' : 'renter'), code: 'NOT_A_PARTY' as const }),
    invalid: async () => { const d = await make(); return { url: `/v1/inspections/${d.visit}/${action}`, body: { nope: 1 }, token: d[by].token }; },
  });
}
contractTests(h, 'POST /v1/inspections/{id}/no-show', {
  method: 'POST', idempotent: 'emptyBody',
  happy: async () => {
    h.clock.set('2026-12-14T09:00:00Z');
    const d = await asked();
    await t.ok(t.act(d.visit, 'confirm', d.owner.token));
    h.clock.set('2026-12-16T10:10:00Z');
    return { url: `/v1/inspections/${d.visit}/no-show`, body: {}, token: h.sessions.user(d.owner.id, 'landlord'), status: 200 };
  },
  outsider: async () => { h.clock.set('2026-12-14T09:00:00Z'); return { url: `/v1/inspections/${(await asked()).visit}/no-show`, body: {}, token: await token('renter'), code: 'NOT_A_PARTY' }; },
  invalid: async () => { h.clock.set('2026-12-14T09:00:00Z'); const d = await asked(); return { url: `/v1/inspections/${d.visit}/no-show`, body: { by: 'host' }, token: d.renter.token }; },
});
contractTests(h, 'GET /v1/inspections/{id}/calendar.ics', {
  method: 'GET', happy: async () => { h.clock.set('2026-12-14T09:00:00Z'); const d = await asked(); return { url: `/v1/inspections/${d.visit}/calendar.ics`, token: d.renter.token, status: 200 }; },
  outsider: async () => ({ url: `/v1/inspections/${(await asked()).visit}/calendar.ics`, token: await token('renter'), code: 'NOT_A_PARTY' }), invalid: async () => ({ url: '/v1/inspections/x/calendar.ics', token: await token('renter') }),
});
for (const [path, right, wrong, bad] of [['agenda', 'landlord', 'renter', 'date=today'], ['free-times', 'agent', 'landlord', 'near=noon']] as const) {
  contractTests(h, `GET /v1/me/${path}`, {
    method: 'GET', happy: async () => ({ url: `/v1/me/${path}`, token: await token(right), status: 200 }), wrongRole: async () => ({ url: `/v1/me/${path}`, token: await token(wrong) }), invalid: async () => ({ url: `/v1/me/${path}?${bad}`, token: await token(right) }),
  });
}

import { describe } from 'vitest';
import { contractTests } from '../helpers/contract.js';
import { PITCH, useRooms } from '../helpers/rooms.js';

const t = useRooms();
const { h } = t;
const scope = { edit_scope: ['photos'] };
const applied = async () => { const home = await t.seeking(); const agent = await t.verified(); return { home, agent, id: await t.apply(agent, home.id) }; };
const offered = async () => { const home = await t.seeking(); const agent = await t.verified(); return { home, agent, id: await t.offered(agent, home) }; };
const token = async (role: 'renter' | 'landlord' | 'agent') => (await t.user(role)).token;

describe('homes and applications', () => {
  contractTests(h, 'POST /v1/listings/{id}/mandate/invite', {
    method: 'POST', idempotent: { otherBody: { edit_scope: [], agent_id: crypto.randomUUID() } },
    happy: async () => { const home = await t.seeking(); return { url: `/v1/listings/${home.id}/mandate/invite`, body: { ...scope, agent_id: (await t.verified()).id }, token: home.owner.token, status: 201 }; },
    wrongRole: async () => ({ url: `/v1/listings/${(await t.seeking()).id}/mandate/invite`, body: { ...scope, agent_id: (await t.verified()).id }, token: await token('agent') }),
    outsider: async () => ({ url: `/v1/listings/${(await t.seeking()).id}/mandate/invite`, body: { ...scope, agent_id: (await t.verified()).id }, token: (await t.landlord()).token, code: 'NOT_FOUND' }),
    invalid: async () => { const home = await t.seeking(); return { url: `/v1/listings/${home.id}/mandate/invite`, body: { agent_id: 'x' }, token: home.owner.token }; },
  });
  contractTests(h, 'POST /v1/listings/{id}/let-myself', {
    method: 'POST', idempotent: 'emptyBody',
    happy: async () => { const home = await t.seeking(); return { url: `/v1/listings/${home.id}/let-myself`, body: {}, token: home.owner.token, status: 200 }; },
    wrongRole: async () => ({ url: `/v1/listings/${(await t.seeking()).id}/let-myself`, body: {}, token: await token('agent') }),
    outsider: async () => ({ url: `/v1/listings/${(await t.seeking()).id}/let-myself`, body: {}, token: (await t.landlord()).token, code: 'NOT_FOUND' }),
    invalid: async () => { const home = await t.seeking(); return { url: `/v1/listings/${home.id}/let-myself`, body: { live: true }, token: home.owner.token }; },
  });
  contractTests(h, 'GET /v1/mandates/open', {
    method: 'GET', happy: async () => ({ url: '/v1/mandates/open', token: await token('agent'), status: 200 }),
    wrongRole: async () => ({ url: '/v1/mandates/open', token: await token('landlord') }), invalid: async () => ({ url: '/v1/mandates/open?limit=0', token: await token('agent') }),
  });
  contractTests(h, 'POST /v1/listings/{id}/applications', {
    method: 'POST', idempotent: { otherBody: { pitch: `${PITCH} Really.` } },
    happy: async () => ({ url: `/v1/listings/${(await t.seeking()).id}/applications`, body: { pitch: PITCH }, token: (await t.verified()).token, status: 201 }),
    wrongRole: async () => ({ url: `/v1/listings/${(await t.seeking()).id}/applications`, body: { pitch: PITCH }, token: await token('landlord') }),
    // A draft is nobody's business but its owner's.
    outsider: async () => ({ url: `/v1/listings/${await t.draft((await t.landlord()).token)}/applications`, body: { pitch: PITCH }, token: (await t.verified()).token, code: 'NOT_FOUND' }),
    invalid: async () => ({ url: `/v1/listings/${(await t.seeking()).id}/applications`, body: { pitch: 'short' }, token: (await t.verified()).token }),
  });
  contractTests(h, 'GET /v1/listings/{id}/applications', {
    method: 'GET', happy: async () => { const { home } = await applied(); return { url: `/v1/listings/${home.id}/applications`, token: home.owner.token, status: 200 }; },
    wrongRole: async () => { const { home, agent } = await applied(); return { url: `/v1/listings/${home.id}/applications`, token: agent.token }; },
    outsider: async () => { const { home } = await applied(); return { url: `/v1/listings/${home.id}/applications`, token: (await t.landlord()).token, code: 'NOT_FOUND' }; },
    invalid: async () => ({ url: '/v1/listings/x/applications', token: await token('landlord') }),
  });
  contractTests(h, 'POST /v1/applications/{id}/shortlist', {
    method: 'POST', idempotent: 'emptyBody',
    happy: async () => { const { id, home } = await applied(); return { url: `/v1/applications/${id}/shortlist`, body: {}, token: home.owner.token, status: 200 }; },
    wrongRole: async () => { const { id, agent } = await applied(); return { url: `/v1/applications/${id}/shortlist`, body: {}, token: agent.token }; },
    outsider: async () => ({ url: `/v1/applications/${(await applied()).id}/shortlist`, body: {}, token: (await t.landlord()).token, code: 'NOT_FOUND' }),
    invalid: async () => ({ url: '/v1/applications/x/shortlist', body: {}, token: await token('landlord') }),
  });
  contractTests(h, 'POST /v1/applications/{id}/appoint', {
    method: 'POST', idempotent: { otherBody: { edit_scope: [] } },
    happy: async () => { const { id, home } = await applied(); return { url: `/v1/applications/${id}/appoint`, body: scope, token: home.owner.token, status: 200 }; },
    wrongRole: async () => { const { id, agent } = await applied(); return { url: `/v1/applications/${id}/appoint`, body: scope, token: agent.token }; },
    outsider: async () => ({ url: `/v1/applications/${(await applied()).id}/appoint`, body: scope, token: (await t.landlord()).token, code: 'NOT_FOUND' }),
    invalid: async () => { const { id, home } = await applied(); return { url: `/v1/applications/${id}/appoint`, body: { edit_scope: ['rent'] }, token: home.owner.token }; },
  });
  for (const [action, make, otherBody] of [['withdraw', applied, null], ['accept', offered, null], ['decline', offered, { reason: 'Too far away' }]] as const) {
    contractTests(h, `POST /v1/applications/{id}/${action}`, {
      method: 'POST', idempotent: otherBody ? { otherBody } : 'emptyBody',
      happy: async () => { const { id, agent } = await make(); return { url: `/v1/applications/${id}/${action}`, body: {}, token: agent.token, status: 200 }; },
      wrongRole: async () => { const { id, home } = await make(); return { url: `/v1/applications/${id}/${action}`, body: {}, token: home.owner.token }; },
      outsider: async () => ({ url: `/v1/applications/${(await make()).id}/${action}`, body: {}, token: (await t.verified()).token, code: 'NOT_FOUND' }),
      invalid: async () => { const { id, agent } = await make(); return { url: `/v1/applications/${id}/${action}`, body: { yes: 1 }, token: agent.token }; },
    });
  }
});

describe('mandates', () => {
  contractTests(h, 'GET /v1/me/mandates', {
    method: 'GET', happy: async () => ({ url: '/v1/me/mandates', token: (await t.managed()).owner.token, status: 200 }),
    wrongRole: async () => ({ url: '/v1/me/mandates', token: await token('renter') }), invalid: async () => ({ url: '/v1/me/mandates?limit=51', token: await token('agent') }),
  });
  for (const [action, body, otherBody, bad] of [['extend', { ends_on: '2027-04-01' }, { ends_on: '2027-05-01' }, { ends_on: 'soon' }], ['end', {}, { reason: 'Selling it' }, { reason: '' }]] as const) {
    contractTests(h, `POST /v1/mandates/{id}/${action}`, {
      method: 'POST', idempotent: { otherBody },
      happy: async () => { const m = await t.managed(); return { url: `/v1/mandates/${m.mandateId}/${action}`, body, token: m.owner.token, status: 200 }; },
      wrongRole: async () => { const m = await t.managed(); return { url: `/v1/mandates/${m.mandateId}/${action}`, body, token: m.agent.token }; },
      outsider: async () => ({ url: `/v1/mandates/${(await t.managed()).mandateId}/${action}`, body, token: (await t.landlord()).token, code: 'NOT_FOUND' }),
      invalid: async () => { const m = await t.managed(); return { url: `/v1/mandates/${m.mandateId}/${action}`, body: bad, token: m.owner.token }; },
    });
  }
});

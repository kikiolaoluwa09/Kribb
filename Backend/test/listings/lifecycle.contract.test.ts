import { beforeEach, describe } from 'vitest';
import { contractTests } from '../helpers/contract.js';
import { useHomes } from '../helpers/homes.js';

const t = useHomes();
const { h, p } = t;
beforeEach(() => { h.world.mandate = null; h.world.activeListings = []; h.world.openDeals = []; });
const url = (id: string, path: string) => `/v1/listings/${id}/${path}`;
const live = async () => { const u = await t.landlord(); return { ...u, listing: await t.live(u.id) }; };
const waiting = async () => {
  const u = await t.landlord();
  const id = await t.draft(u.token);
  await t.complete(id);
  await p.post(url(id, 'submit'), {}, u.token);
  return id;
};
const wrong = (path: string) => async () => ({ url: url((await live()).listing, path), token: (await t.user('renter')).token, body: {} });
const outsider = (path: string) => async () => ({ url: url((await live()).listing, path), token: (await t.landlord()).token, body: {}, code: 'NOT_FOUND' as const });
const invalid = (path: string) => async () => { const m = await live(); return { url: url(m.listing, path), token: m.token, body: { extra: 1 } }; };

describe('keeping a listing', () => {
  for (const path of ['confirm-availability', 'pause']) {
    contractTests(h, `POST /v1/listings/{id}/${path}`, {
      tags: path === 'pause' ? '[FR-4.1]' : '[FR-4.3]', method: 'POST', happy: async () => { const m = await live(); return { url: url(m.listing, path), token: m.token, body: {}, status: 200 }; }, wrongRole: wrong(path), outsider: outsider(path), invalid: invalid(path), idempotent: 'emptyBody',
    });
  }
  contractTests(h, 'POST /v1/listings/{id}/resume', {
    method: 'POST', happy: async () => { const m = await live(); await p.post(url(m.listing, 'pause'), {}, m.token); return { url: url(m.listing, 'resume'), token: m.token, body: {}, status: 200 }; }, wrongRole: wrong('resume'), outsider: outsider('resume'), invalid: invalid('resume'), idempotent: 'emptyBody',
  });
  contractTests(h, 'GET /v1/listings/{id}/stats', {
    tags: '[FR-4.4]', method: 'GET', happy: async () => { const m = await live(); return { url: url(m.listing, 'stats'), token: m.token, status: 200 }; }, wrongRole: async () => ({ url: url((await live()).listing, 'stats'), token: (await t.user('renter')).token }),
    outsider: async () => ({ url: url((await live()).listing, 'stats'), token: (await t.landlord()).token, code: 'NOT_FOUND' }), invalid: async () => { const m = await live(); return { url: url(m.listing, 'stats?period=1y'), token: m.token }; },
  });
  const edited = async () => {
    const m = await live();
    const agent = await t.user('agent');
    t.mandate(m.listing, m.id, agent.id);
    await t.patch(agent.token, m.listing, { description: 'Freshly painted.' });
    const edit = (await t.get(agent.token, m.listing)).body.undoable_edits[0].id as string;
    return { ...m, agent, undo: url(m.listing, `edits/${edit}/undo`) };
  };
  contractTests(h, 'POST /v1/listings/{id}/edits/{editId}/undo', {
    tags: '[FR-4.5]', method: 'POST', happy: async () => { const e = await edited(); return { url: e.undo, token: e.agent.token, body: {}, status: 200 }; }, wrongRole: async () => { const e = await edited(); return { url: e.undo, token: e.token, body: {} }; },
    outsider: async () => { const e = await edited(); return { url: e.undo, token: (await t.user('agent')).token, body: {}, code: 'MANDATE_SCOPE' }; }, invalid: async () => { const e = await edited(); return { url: url(e.listing, 'edits/x/undo'), token: e.agent.token, body: {} }; }, idempotent: 'emptyBody',
  });
});

describe('listing reviewers', () => {
  const token = async () => (await t.staff()).token;
  const support = async () => (await t.staff('support')).token;
  const ops = (id: string, path: string) => `/v1/ops/listings/${id}/${path}`;
  contractTests(h, 'GET /v1/ops/listings/review-queue', { tags: '[FR-3.6]', method: 'GET', happy: async () => ({ url: '/v1/ops/listings/review-queue', token: await token(), status: 200 }), wrongRole: async () => ({ url: '/v1/ops/listings/review-queue', token: await support() }), invalid: async () => ({ url: '/v1/ops/listings/review-queue?limit=0', token: await token() }) });
  contractTests(h, 'GET /v1/ops/listings/reports', { tags: '[FR-6.3]', method: 'GET', happy: async () => ({ url: '/v1/ops/listings/reports', token: await token(), status: 200 }), wrongRole: async () => ({ url: '/v1/ops/listings/reports', token: await support() }), invalid: async () => ({ url: '/v1/ops/listings/reports?status=lost', token: await token() }) });
  contractTests(h, 'GET /v1/ops/listings/{id}', { method: 'GET', happy: async () => ({ url: `/v1/ops/listings/${await waiting()}`, token: await token(), status: 200 }), wrongRole: async () => ({ url: `/v1/ops/listings/${crypto.randomUUID()}`, token: await support() }), invalid: async () => ({ url: '/v1/ops/listings/x', token: await token() }) });
  contractTests(h, 'POST /v1/ops/listings/{id}/approve', {
    tags: '[FR-3.6]', method: 'POST', happy: async () => { const id = await waiting(); return { url: ops(id, 'approve'), token: await token(), headers: { 'if-match': String((await t.row(id)).version) }, body: {}, status: 200 }; }, wrongRole: async () => ({ url: ops(crypto.randomUUID(), 'approve'), token: await support(), body: {} }),
    invalid: async () => ({ url: ops(await waiting(), 'approve'), token: await token(), body: {} }), idempotent: 'emptyBody', // no If-Match
  });
  contractTests(h, 'POST /v1/ops/listings/{id}/request-changes', {
    method: 'POST', happy: async () => ({ url: ops(await waiting(), 'request-changes'), token: await token(), body: { reasons: ['price_unclear'] }, status: 200 }), wrongRole: async () => ({ url: ops(crypto.randomUUID(), 'request-changes'), token: await support(), body: { reasons: ['other'] } }),
    invalid: async () => ({ url: ops(await waiting(), 'request-changes'), token: await token(), body: { reasons: [] } }), idempotent: { otherBody: { reasons: ['other'] } },
  });
  contractTests(h, 'POST /v1/ops/listings/{id}/reject', {
    method: 'POST', happy: async () => ({ url: ops(await waiting(), 'reject'), token: await token(), body: { reason: 'duplicate' }, status: 200 }), wrongRole: async () => ({ url: ops(crypto.randomUUID(), 'reject'), token: await support(), body: { reason: 'duplicate' } }),
    invalid: async () => ({ url: ops(await waiting(), 'reject'), token: await token(), body: {} }), idempotent: { otherBody: { reason: 'not_a_home' } },
  });
  contractTests(h, 'POST /v1/ops/listings/{id}/pause', {
    tags: '[E21]', method: 'POST', happy: async () => ({ url: ops((await live()).listing, 'pause'), token: await token(), body: {}, status: 200 }), wrongRole: async () => ({ url: ops(crypto.randomUUID(), 'pause'), token: await support(), body: {} }),
    invalid: async () => ({ url: ops((await live()).listing, 'pause'), token: await token(), body: { note: '' } }), idempotent: { otherBody: { note: 'Another reason' } },
  });
  contractTests(h, 'POST /v1/ops/listings/{id}/dismiss-reports', {
    method: 'POST', happy: async () => { const { listing } = await live(); const { id } = await t.user('renter'); await h.ctx.db.tx((tx) => t.services().review.report(tx, id, listing, { reason: 'other' })); return { url: ops(listing, 'dismiss-reports'), token: await token(), body: {}, status: 200 }; },
    wrongRole: async () => ({ url: ops(crypto.randomUUID(), 'dismiss-reports'), token: await support(), body: {} }), invalid: async () => ({ url: ops((await live()).listing, 'dismiss-reports'), token: await token(), body: { all: true } }), idempotent: 'emptyBody',
  });
});

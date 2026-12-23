import { beforeEach, describe } from 'vitest';
import { contractTests } from '../helpers/contract.js';
import { useHomes } from '../helpers/homes.js';

const t = useHomes({ workers: false });
const { h, p } = t;
beforeEach(() => { h.world.openDeals = []; h.world.inspection = 'none'; });
const renter = async () => (await t.user('renter')).token;
const landlord = async () => (await t.landlord()).token;
const home = async (set = {}) => t.live((await t.landlord()).id, set);
/** Exists, but this renter mustn't know: it is still in early access. */
const hidden = () => home({ earlyAccessUntil: new Date('2099-01-01') });

describe('finding a home', () => {
  for (const [path, bad, tags] of [
    ['/v1/feed', 'sort=oldest', '[FR-5.2]'], ['/v1/search', 'bedrooms=9', '[FR-5.1]'], ['/v1/search/map?bbox=3.4,6.4,3.5,6.5', 'bbox=1,2', '[FR-5.5]'], ['/v1/search/recent', null, '[FR-5.1]'], ['/v1/picked-for-you', null, '[FR-5.2]'], ['/v1/saved/homes', 'cursor=x', '[FR-5.6]'], ['/v1/saved/searches', null, '[FR-5.7]'],
  ] as const) {
    contractTests(h, `GET ${path.split('?')[0]!}`, {
      tags, method: 'GET', happy: async () => ({ url: path, token: await renter(), status: 200 }), wrongRole: async () => ({ url: path, token: await landlord() }), ...(bad ? { invalid: async () => ({ url: `${path.split('?')[0]!}?${bad}`, token: await renter() }) } : {}),
    });
  }
  for (const path of ['', '/similar']) {
    contractTests(h, `GET /v1/homes/{id}${path}`, {
      tags: path ? '[FR-6.2]' : '[FR-6.1]', method: 'GET', happy: async () => ({ url: `/v1/homes/${await home()}${path}`, token: await renter(), status: 200 }), wrongRole: async () => ({ url: `/v1/homes/${await home()}${path}`, token: await landlord() }),
      outsider: async () => ({ url: `/v1/homes/${await hidden()}${path}`, token: await renter(), code: 'NOT_FOUND' }), invalid: async () => ({ url: `/v1/homes/x${path}`, token: await renter() }),
    });
  }
  contractTests(h, 'POST /v1/homes/{id}/report', {
    tags: '[FR-6.3]', method: 'POST', happy: async () => ({ url: `/v1/homes/${await home()}/report`, token: await renter(), body: { reason: 'scam' }, status: 201 }), wrongRole: async () => ({ url: `/v1/homes/${await home()}/report`, token: await landlord(), body: { reason: 'scam' } }),
    outsider: async () => ({ url: `/v1/homes/${await hidden()}/report`, token: await renter(), body: { reason: 'scam' }, code: 'NOT_FOUND' }), invalid: async () => ({ url: `/v1/homes/${await home()}/report`, token: await renter(), body: { reason: 'ugly' } }), idempotent: { otherBody: { reason: 'other' } },
  });
  contractTests(h, 'POST /v1/homes/{id}/share-link', {
    tags: '[FR-6.4]', method: 'POST', happy: async () => ({ url: `/v1/homes/${await home()}/share-link`, token: await renter(), body: {}, status: 200 }), wrongRole: async () => ({ url: `/v1/homes/${await home()}/share-link`, token: await landlord(), body: {} }),
    outsider: async () => ({ url: `/v1/homes/${await hidden()}/share-link`, token: await renter(), body: {}, code: 'NOT_FOUND' }), invalid: async () => ({ url: `/v1/homes/${await home()}/share-link`, token: await renter(), body: { to: 'x' } }), idempotent: 'emptyBody',
  });
});

describe('saving', () => {
  contractTests(h, 'PUT /v1/saved/homes/{id}', {
    tags: '[FR-5.6]', method: 'PUT', happy: async () => ({ url: `/v1/saved/homes/${await home()}`, token: await renter(), status: 204 }), wrongRole: async () => ({ url: `/v1/saved/homes/${await home()}`, token: await landlord() }),
    outsider: async () => ({ url: `/v1/saved/homes/${await hidden()}`, token: await renter(), code: 'NOT_FOUND' }), invalid: async () => ({ url: '/v1/saved/homes/x', token: await renter() }),
  });
  contractTests(h, 'DELETE /v1/saved/homes/{id}', { tags: '[FR-5.6]', method: 'DELETE', happy: async () => ({ url: `/v1/saved/homes/${await home()}`, token: await renter(), status: 204 }), wrongRole: async () => ({ url: `/v1/saved/homes/${await home()}`, token: await landlord() }), invalid: async () => ({ url: '/v1/saved/homes/x', token: await renter() }) });
  const body = { name: 'Near work', criteria: { bedrooms: [2] } };
  contractTests(h, 'POST /v1/saved/searches', {
    tags: '[FR-5.7]', method: 'POST', happy: async () => ({ url: '/v1/saved/searches', token: await renter(), body, status: 201 }), wrongRole: async () => ({ url: '/v1/saved/searches', token: await landlord(), body }),
    invalid: async () => ({ url: '/v1/saved/searches', token: await renter(), body: { name: 'x', criteria: { rent_min: 5, rent_max: 1 } } }), idempotent: { otherBody: { ...body, name: 'Near school' } },
  });
  const search = async () => { const token = await renter(); return { token, url: `/v1/saved/searches/${(await p.post('/v1/saved/searches', body, token)).body.id as string}` }; };
  contractTests(h, 'PATCH /v1/saved/searches/{id}', {
    tags: '[FR-5.7]', method: 'PATCH', happy: async () => ({ ...(await search()), body: { paused: true }, status: 200 }), wrongRole: async () => ({ url: (await search()).url, token: await landlord(), body: {} }),
    outsider: async () => ({ url: (await search()).url, token: await renter(), body: { paused: true }, code: 'NOT_FOUND' }), invalid: async () => ({ ...(await search()), body: { opened: false } }),
  });
  contractTests(h, 'DELETE /v1/saved/searches/{id}', {
    tags: '[FR-5.7]', method: 'DELETE', happy: async () => ({ ...(await search()), status: 204 }), wrongRole: async () => ({ url: (await search()).url, token: await landlord() }),
    outsider: async () => ({ url: (await search()).url, token: await renter(), code: 'NOT_FOUND' }), invalid: async () => ({ url: '/v1/saved/searches/x', token: await renter() }),
  });
});

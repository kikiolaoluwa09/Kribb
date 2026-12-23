import { beforeEach, describe } from 'vitest';
import { contractTests } from '../helpers/contract.js';
import { useHomes } from '../helpers/homes.js';

const t = useHomes();
const { h } = t;
beforeEach(() => { h.world.mandate = null; h.world.activeListings = []; h.world.openDeals = []; });
const renter = async () => (await t.user('renter')).token;
const agent = async () => (await t.user('agent')).token;
/** A landlord with a draft. */
const mine = async () => { const u = await t.landlord(); return { ...u, listing: await t.draft(u.token) }; };
/** Another landlord, calling about that draft. */
const theirs = async () => ({ listing: (await mine()).listing, token: (await t.landlord()).token });

describe('listing endpoints', () => {
  contractTests(h, 'POST /v1/listings', {
    tags: '[FR-3.1]', method: 'POST', happy: async () => ({ url: '/v1/listings', token: (await t.landlord()).token, body: { title: 'A home by the water' }, status: 201 }),
    wrongRole: async () => ({ url: '/v1/listings', token: await agent(), body: {} }), invalid: async () => ({ url: '/v1/listings', token: (await t.landlord()).token, body: { title: 'Hi' } }), idempotent: { otherBody: { title: 'Another home' } },
  });
  contractTests(h, 'GET /v1/listings/{id}', {
    method: 'GET', happy: async () => { const m = await mine(); return { url: `/v1/listings/${m.listing}`, token: m.token, status: 200 }; }, wrongRole: async () => ({ url: `/v1/listings/${(await mine()).listing}`, token: await renter() }),
    outsider: async () => { const x = await theirs(); return { url: `/v1/listings/${x.listing}`, token: x.token, code: 'NOT_FOUND' }; }, invalid: async () => ({ url: '/v1/listings/nope', token: (await t.landlord()).token }),
  });
  contractTests(h, 'PATCH /v1/listings/{id}', {
    method: 'PATCH', happy: async () => { const m = await mine(); return { url: `/v1/listings/${m.listing}`, token: m.token, headers: { 'if-match': '1' }, body: { bathrooms: 1 }, status: 200 }; },
    wrongRole: async () => ({ url: `/v1/listings/${(await mine()).listing}`, token: await renter(), body: {} }), outsider: async () => { const x = await theirs(); return { url: `/v1/listings/${x.listing}`, token: x.token, headers: { 'if-match': '1' }, body: { bathrooms: 1 }, code: 'NOT_FOUND' }; },
    invalid: async () => { const m = await mine(); return { url: `/v1/listings/${m.listing}`, token: m.token, body: { bathrooms: 1 } }; }, // no If-Match
  });
  contractTests(h, 'DELETE /v1/listings/{id}', {
    method: 'DELETE', happy: async () => { const m = await mine(); return { url: `/v1/listings/${m.listing}`, token: m.token, status: 204 }; }, wrongRole: async () => ({ url: `/v1/listings/${(await mine()).listing}`, token: await agent() }),
    outsider: async () => { const x = await theirs(); return { url: `/v1/listings/${x.listing}`, token: x.token, code: 'NOT_FOUND' }; }, invalid: async () => ({ url: '/v1/listings/nope', token: (await t.landlord()).token }),
  });
  contractTests(h, 'GET /v1/me/listings', {
    tags: '[FR-4.7]', method: 'GET', happy: async () => ({ url: '/v1/me/listings', token: (await mine()).token, status: 200 }), wrongRole: async () => ({ url: '/v1/me/listings', token: await renter() }), invalid: async () => ({ url: '/v1/me/listings?status=lost', token: await agent() }),
  });
  contractTests(h, 'POST /v1/me/listings/active-set', {
    method: 'POST', happy: async () => { const u = await t.landlord(); return { url: '/v1/me/listings/active-set', token: u.token, body: { listing_ids: [await t.live(u.id)] }, status: 200 }; }, wrongRole: async () => ({ url: '/v1/me/listings/active-set', token: await renter(), body: { listing_ids: [] } }),
    outsider: async () => ({ url: '/v1/me/listings/active-set', token: (await t.landlord()).token, body: { listing_ids: [await t.live((await t.landlord()).id)] }, code: 'NOT_FOUND' }), invalid: async () => ({ url: '/v1/me/listings/active-set', token: await agent(), body: {} }), idempotent: { otherBody: { listing_ids: [] } },
  });
  const photo = { kind: 'photo', content_type: 'image/png', size: 5_000, room_label: 'Kitchen' };
  contractTests(h, 'POST /v1/listings/{id}/media/upload-url', {
    tags: '[FR-3.2]', method: 'POST', happy: async () => { const m = await mine(); return { url: `/v1/listings/${m.listing}/media/upload-url`, token: m.token, body: photo, status: 201 }; }, wrongRole: async () => ({ url: `/v1/listings/${(await mine()).listing}/media/upload-url`, token: await renter(), body: photo }),
    outsider: async () => { const x = await theirs(); return { url: `/v1/listings/${x.listing}/media/upload-url`, token: x.token, body: photo, code: 'NOT_FOUND' }; }, invalid: async () => { const m = await mine(); return { url: `/v1/listings/${m.listing}/media/upload-url`, token: m.token, body: { ...photo, size: 0 } }; },
    idempotent: { otherBody: { ...photo, size: 6_000 } },
  });
  contractTests(h, 'PUT /v1/listings/{id}/media/order', {
    method: 'PUT', happy: async () => { const m = await mine(); const ids = await t.readyPhotos(m.listing, 2); return { url: `/v1/listings/${m.listing}/media/order`, token: m.token, body: { photos: ids.reverse().map((id) => ({ id })) }, status: 200 }; },
    wrongRole: async () => ({ url: `/v1/listings/${(await mine()).listing}/media/order`, token: await renter(), body: { photos: [] } }), outsider: async () => { const x = await theirs(); return { url: `/v1/listings/${x.listing}/media/order`, token: x.token, body: { photos: [] }, code: 'NOT_FOUND' }; },
    invalid: async () => { const m = await mine(); return { url: `/v1/listings/${m.listing}/media/order`, token: m.token, body: { photos: ['x'] } }; },
  });
  contractTests(h, 'DELETE /v1/listings/{id}/media/{mediaId}', {
    method: 'DELETE', happy: async () => { const m = await mine(); const [id] = await t.readyPhotos(m.listing, 1); return { url: `/v1/listings/${m.listing}/media/${id}`, token: m.token, status: 204 }; },
    wrongRole: async () => ({ url: `/v1/listings/${(await mine()).listing}/media/${crypto.randomUUID()}`, token: await renter() }), invalid: async () => { const m = await mine(); return { url: `/v1/listings/${m.listing}/media/x`, token: m.token }; },
    outsider: async () => { const [a, b] = [await mine(), await mine()]; const [id] = await t.readyPhotos(a.listing, 1); return { url: `/v1/listings/${b.listing}/media/${id}`, token: b.token, code: 'NOT_FOUND' }; }, // my listing, someone else's photo
  });
  const document = async (m: { listing: string; token: string }) => ({ kind: 'ownership', media_id: await t.send(m.token, m.listing, { kind: 'document', content_type: 'application/pdf' }, Buffer.from('%PDF-1.4')) });
  contractTests(h, 'POST /v1/listings/{id}/documents', {
    tags: '[FR-3.5]', method: 'POST', happy: async () => { const m = await mine(); return { url: `/v1/listings/${m.listing}/documents`, token: m.token, body: await document(m), status: 201 }; }, wrongRole: async () => ({ url: `/v1/listings/${(await mine()).listing}/documents`, token: await agent(), body: { kind: 'ownership', media_id: crypto.randomUUID() } }),
    outsider: async () => { const [a, b] = [await mine(), await mine()]; return { url: `/v1/listings/${b.listing}/documents`, token: b.token, body: await document(a), code: 'NOT_FOUND' }; }, // someone else's upload
    invalid: async () => { const m = await mine(); return { url: `/v1/listings/${m.listing}/documents`, token: m.token, body: { kind: 'selfie', media_id: crypto.randomUUID() } }; }, idempotent: { otherBody: { kind: 'landlord_id', media_id: crypto.randomUUID() } },
  });
  contractTests(h, 'POST /v1/listings/{id}/submit', {
    tags: '[FR-3.6]', method: 'POST', happy: async () => { const m = await mine(); await t.complete(m.listing); return { url: `/v1/listings/${m.listing}/submit`, token: m.token, body: {}, status: 200 }; }, wrongRole: async () => ({ url: `/v1/listings/${(await mine()).listing}/submit`, token: await agent(), body: {} }),
    outsider: async () => { const x = await theirs(); return { url: `/v1/listings/${x.listing}/submit`, token: x.token, body: {}, code: 'NOT_FOUND' }; }, invalid: async () => { const m = await mine(); return { url: `/v1/listings/${m.listing}/submit`, token: m.token, body: { force: true } }; }, idempotent: 'emptyBody',
  });
  contractTests(h, 'GET /v1/areas', { method: 'GET', happy: async () => ({ url: '/v1/areas?q=yaba', token: await renter(), status: 200 }), wrongRole: async () => ({ url: '/v1/areas', token: (await t.staff()).token }), invalid: async () => ({ url: '/v1/areas?name=yaba', token: await renter() }) });
});

import { eq, sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { schema } from '../../src/platform/db/index.js';
import { bps } from '../../src/platform/money/index.js';
import { useHomes } from '../helpers/homes.js';

const lines: string[] = [];
const keep = (...a: unknown[]) => { lines.push(JSON.stringify(a)); };
const t = useHomes({ logger: { debug: keep, info: keep, warn: keep, error: keep } });
const { p } = t;
const MINIMUM = 233_344_500;
const ADDRESS = /Zanzibar|3\.47231|6\.44781/;

it('[R9][R10] the private minimum and the exact place appear in no answer, event, version, audit row or log, whoever asks', async () => {
  const [owner, renter, agent, reviewer, admin] = [await t.landlord(), await t.user('renter'), await t.user('agent'), await t.staff(), await t.staff('admin')];
  const id = await t.draft(owner.token, { private_minimum: MINIMUM, address_line: '27 Zanzibar Crescent', pin: { lat: 6.44781, lng: 3.47231 } });
  await t.complete(id);
  t.mandate(id, owner.id, agent.id, ['photos', 'description', 'features'], bps(1_000));
  await p.post(`/v1/listings/${id}/submit`, {}, owner.token);
  await p.post(`/v1/ops/listings/${id}/approve`, {}, reviewer.token, { headers: { 'if-match': String((await t.row(id)).version) } });
  await t.patch(agent.token, id, { description: 'Freshly painted.' });
  await t.db().update(schema.listings).set({ earlyAccessUntil: null }).where(eq(schema.listings.id, id));
  const slug = (await p.post(`/v1/homes/${id}/share-link`, {}, renter.token)).body.slug as string;
  await p.send('PUT', `/v1/saved/homes/${id}`, { token: renter.token });
  await p.post(`/v1/homes/${id}/report`, { reason: 'other' }, renter.token);

  // Every GET this module serves, for everyone allowed to call it. A new one fails here until it is added.
  const calls: Record<string, string[]> = {
    '/v1/listings/{id}': [agent.token], '/v1/listings/{id}/stats': [agent.token], '/v1/me/listings': [agent.token], '/v1/areas': [renter.token],
    '/v1/feed': [renter.token], '/v1/search': [renter.token], '/v1/search/map': [renter.token], '/v1/search/recent': [renter.token], '/v1/picked-for-you': [renter.token], '/v1/homes/{id}': [renter.token], '/v1/homes/{id}/similar': [renter.token],
    '/v1/saved/homes': [renter.token], '/v1/saved/searches': [renter.token], '/v1/public/listings/{slug}': [''],
    '/v1/ops/listings/review-queue': [reviewer.token], '/v1/ops/listings/reports': [reviewer.token], '/v1/ops/listings/{id}': [reviewer.token],
  };
  const doc = (await p.get('/v1/openapi.json')).body as { paths: Record<string, Record<string, unknown>> };
  const mine = Object.entries(doc.paths).filter(([path, methods]) => 'get' in methods && /listings|homes|search|feed|picked|areas/.test(path)).map(([path]) => path);
  expect(mine.sort()).toEqual(Object.keys(calls).sort());
  for (const [path, tokens] of Object.entries(calls)) {
    const url = path.replace('{id}', id).replace('{slug}', slug) + (path.endsWith('/map') ? '?bbox=3.4,6.4,3.5,6.5' : '');
    for (const token of tokens) {
      const r = await p.get(url, token || undefined);
      expect(r.status, url).toBe(200);
      const body = JSON.stringify(r.body);
      expect(body, url).not.toMatch(/private_minimum|233344500|2,333,445/);
      // The mandated agent and the reviewer work with the address; nobody else has it.
      if (token !== agent.token && token !== reviewer.token) expect(body, url).not.toMatch(ADDRESS);
    }
  }
  // Asking for it by its own name, or guessing at it, says nothing either.
  for (const token of [agent.token, renter.token, admin.token]) expect(JSON.stringify((await t.patch(token, id, { private_minimum: MINIMUM })).body)).not.toMatch(/233344500|2,333,445/);
  await t.settled();
  for (const table of [schema.domainEvents, schema.auditLog, schema.idempotencyKeys, schema.listingVersions, schema.listingActivity, schema.listingEditLog]) {
    const { rows } = await t.db().execute<{ row: string }>(sql`SELECT t::text AS row FROM ${table} t`);
    expect(rows.length).toBeGreaterThan(0);
    const all = rows.map((r) => r.row).join('\n');
    expect(all).not.toMatch(/233344500|2,333,445/);
    expect(all).not.toMatch(ADDRESS);
  }
  expect(lines.length).toBeGreaterThan(0);
  expect(lines.join('\n')).not.toMatch(new RegExp(`233344500|${ADDRESS.source}`));
  // The landlord does see it.
  expect((await t.get(owner.token, id)).body.private_minimum.amount).toBe(MINIMUM);
});

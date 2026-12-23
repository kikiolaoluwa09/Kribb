import { mkdirSync, writeFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { newId } from '../../src/platform/ids.js';
import { useHomes } from '../helpers/homes.js';

/** 14.3: with 10,000 live homes. `WRITE_EXPLAIN=1` also writes the plans to docs/performance/. */
const t = useHomes({ workers: false });
const { h, p } = t;
const HOMES = 10_000;
let ids: string[] = [];
let areaIds: string[] = [];
const run = (q: ReturnType<typeof sql>) => t.db().execute(q);

beforeAll(async () => {
  const [owner, agent] = [await t.landlord(), await t.user('agent')];
  await run(sql`INSERT INTO core.areas (id, name, lga) SELECT gen_random_uuid(), 'District ' || n, 'Eti-Osa' FROM generate_series(1, 60) n`);
  await run(sql`INSERT INTO core.listings (id, owner_id, status, showing_mode, title, description, bedrooms, bathrooms, annual_rent, caution_deposit, address_line, area_id, pin, public_pin, features, checks, search_text,
      created_at, approved_at, published_at, refreshed_at, availability_confirmed_at, agent_id, agent_commission_bps, agent_commission_payer, current_version)
    SELECT gen_random_uuid(), ${owner.id}, 'live', CASE WHEN n % 2 = 0 THEN 'agent' ELSE 'direct' END, 'Home ' || n || (ARRAY[' bright flat', ' garden duplex', ' studio', ' terrace'])[1 + n % 4], repeat('A quiet street close to shops and schools. ', 8) || CASE WHEN n % 97 = 0 THEN 'Rooftop pool.' ELSE '' END,
      n % 5, 1 + n % 4, 50000000 + (n * 7919 % 9000) * 100000, 10000000, n || ' Street', a.id, pt, ST_Project(pt, 300, n), ARRAY['parking'] || CASE WHEN n % 3 = 0 THEN ARRAY['borehole'] ELSE ARRAY[]::text[] END, ARRAY['identity', 'ownership', 'landlord_id', 'utility_bill'],
      a.name || ' Eti-Osa ' || (ARRAY['Admiralty', 'Fola Osibo', 'Herbert Macaulay', 'Bourdillon', 'Awolowo', 'Akin Adesola', 'Ozumba'])[1 + n % 7] || ' ' || substr(md5(n::text), 1, 8) || ' Estate',
      now, now, now, now - n * interval '1 minute', now, CASE WHEN n % 2 = 0 THEN ${agent.id}::uuid END, CASE WHEN n % 2 = 0 THEN 1000 END, CASE WHEN n % 2 = 0 THEN 'renter' END, 1
    FROM generate_series(1, ${HOMES}::int) n JOIN (SELECT id, name, row_number() OVER (ORDER BY id) AS k FROM core.areas WHERE name LIKE 'District %') a ON a.k = 1 + n % 60
      CROSS JOIN LATERAL (SELECT ST_SetSRID(ST_MakePoint(3.0 + (n * 31 % 1000) / 1000.0, 6.4 + (n * 17 % 997) / 3300.0), 4326)::geography AS pt, ${h.clock.now().toISOString()}::timestamptz AS now) x`);
  await run(sql`INSERT INTO core.listing_media (id, listing_id, kind, storage_key, room_label, position, status, width, height) SELECT gen_random_uuid(), l.id, 'photo', 'public/listing_photo/' || gen_random_uuid(), 'Room', n, 'ready', 1200, 900 FROM core.listings l, generate_series(0, 5) n`);
  await run(sql`INSERT INTO core.listing_versions (listing_id, version, snapshot, published_at) SELECT id, 1, '{}', published_at FROM core.listings`);
  const owns = new pg.Client({ connectionString: h.database.ownerUrl }); // autovacuum does this in production
  await owns.connect();
  await owns.query('VACUUM ANALYZE core.listings, core.listing_media, core.areas');
  await owns.end();
  ids = (await run(sql`SELECT id FROM core.listings ORDER BY md5(id::text) LIMIT 400`)).rows.map((r) => r['id'] as string);
  areaIds = (await run(sql`SELECT id FROM core.areas WHERE name LIKE 'District %' ORDER BY id`)).rows.map((r) => r['id'] as string);
  t.shop.boosted = [...ids.slice(0, 300), newId()];
}, 90_000);

const SEARCHES: [string, (i: number) => string][] = [
  ['newest first', () => '/v1/search?limit=50'],
  ['by price, one area', (i) => `/v1/search?limit=50&sort=price_asc&area_ids=${areaIds[i % 60]!}`],
  ['by total price, up to a budget', (i) => `/v1/search?limit=50&sort=price_desc&price_mode=total&rent_max=${(100 + i) * 1_000_000}`],
  ['by total price, no budget', () => '/v1/search?limit=50&sort=price_asc&price_mode=total'], // a worked-out figure, so this one reads every live home
  ['a street, misspelt', (i) => `/v1/search?limit=50&q=${['herbert macauley', 'fola osibo', 'admiralty', 'rooftop pool'][i % 4]!}`],
  ['best match', (i) => `/v1/search?limit=50&sort=best_match&q=district%20${1 + (i % 60)}`],
  ['inside a map box', (i) => `/v1/search?limit=50&bbox=${3 + (i % 8) / 10},6.45,${3.1 + (i % 8) / 10},6.55`],
];
const OTHERS: [string, (i: number) => string][] = [
  ['map, a neighbourhood', (i) => `/v1/search/map?bbox=${3 + (i % 8) / 10},6.45,${3.04 + (i % 8) / 10},6.49`],
  ['map, all of Lagos', () => '/v1/search/map?bbox=2.7,6.3,4.3,6.8&price_mode=total'],
  ['feed', () => '/v1/feed?limit=50'],
];
const DETAIL: [string, (i: number) => string][] = [['a home', (i) => `/v1/homes/${ids[i]!}`], ['similar homes', (i) => `/v1/homes/${ids[i]!}/similar`]];
/** Milliseconds for the slowest 1 in 20, and the largest answer. One at a time, after a warm-up. */
const measure = async (url: (i: number) => string, times = 40) => {
  const { token } = await t.user('renter'); // one person may make only so many calls a minute
  const took: number[] = [];
  let bytes = 0;
  for (let i = -3; i < times; i++) {
    const from = performance.now();
    const r = await p.get(url(Math.abs(i)), token);
    if (i >= 0) took.push(performance.now() - from);
    expect(r.status, JSON.stringify(r.body).slice(0, 300)).toBe(200);
    bytes = Math.max(bytes, Buffer.byteLength(JSON.stringify(r.body)));
  }
  return { p95: took.sort((a, b) => a - b)[Math.floor(times * 0.95)]!, bytes };
};

describe('with 10,000 live homes', () => {
  const results: string[] = [];
  for (const [group, target] of [[SEARCHES, 500], [OTHERS, 500], [DETAIL, 300]] as const) {
    for (const [name, url] of group) {
      it(`${name}: p95 within ${target} ms and at most 50 KB`, async () => {
        const { p95, bytes } = await measure(url);
        results.push(`| ${name} | ${p95.toFixed(0)} ms | ${target} ms | ${(bytes / 1024).toFixed(1)} KB |`);
        expect(p95).toBeLessThanOrEqual(target);
        expect(bytes).toBeLessThanOrEqual(50 * 1024);
      }, 60_000);
    }
  }
  it('uses the indexes', async () => {
    const { token } = await t.user('renter');
    const sent: { text: string; values: unknown[] }[] = [];
    const query = pg.Client.prototype.query as (...a: unknown[]) => unknown;
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...a: unknown[]) {
      const [c, values] = a as [string | { text: string; values?: unknown[] }, unknown];
      if (typeof c === 'object') sent.push({ text: c.text, values: c.values ?? (Array.isArray(values) ? values : []) });
      return query.apply(this, a);
    });
    const plans: string[] = [];
    const wanted: Record<string, RegExp> = {
      'newest first': /listings_live_recent/, 'by price, one area': /listings_feed|listings_live_rent/, 'by total price, up to a budget': /listings_live_rent/, 'a street, misspelt': /listings_search_text[\s\S]*listings_text|listings_text[\s\S]*listings_search_text/, 'inside a map box': /listings_geo/, 'map, a neighbourhood': /listings_geo/, feed: /listings_live_recent/, 'a home': /listings_pkey/, 'similar homes': /listings_geo|listings_feed/,
    };
    const client = new pg.Client({ connectionString: h.database.appUrl });
    await client.connect();
    try {
      for (const [name, url] of [...SEARCHES, ...OTHERS, ...DETAIL]) {
        sent.length = 0;
        await p.get(url(350), token);
        const mine = sent.filter((x) => /from "core"\."listings"/.test(x.text) && x.text.startsWith('select')).map((x) => ({ ...x }));
        const seen: string[] = [];
        for (const x of mine) seen.push(((await query.call(client, `EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${x.text}`, x.values)) as pg.QueryResult<Record<string, string>>).rows.map((r) => r['QUERY PLAN']).join('\n'));
        plans.push(`## ${name}\n\n\`GET ${url(0).replace(/[0-9a-f-]{36}/g, '<id>')}\`\n\n${seen.map((s) => `\`\`\`\n${s.replace(/[0-9a-f]{8}-[0-9a-f-]{27}(,[0-9a-f]{8}-[0-9a-f-]{27})+/g, '<ids>').replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '<id>')}\n\`\`\``).join('\n\n')}`);
        if (wanted[name]) expect.soft(seen.join('\n'), name).toMatch(wanted[name]);
      }
    } finally { spy.mockRestore(); await client.end(); }
    if (process.env['WRITE_EXPLAIN']) {
      mkdirSync('docs/performance', { recursive: true });
      writeFileSync('docs/performance/listings.md', `# Finding a home, with 10,000 live homes\n\nWritten by \`WRITE_EXPLAIN=1 pnpm vitest run test/listings/performance.test.ts\` on invented data. The test checks the targets and the indexes on every run. Times are from one development machine, through the whole API, one call at a time.\n\n| Request | p95 | Target | Largest answer |\n|---|---|---|---|\n${results.join('\n')}\n\n${plans.join('\n\n')}\n`);
    }
  }, 60_000);
});

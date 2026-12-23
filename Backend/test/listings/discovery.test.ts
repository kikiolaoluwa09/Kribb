import { eq, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { schema as tables } from '../../src/platform/db/index.js';
import { schema } from '../../src/platform/db/index.js';
import { newId } from '../../src/platform/ids.js';
import { add, applyBps, bps, kobo } from '../../src/platform/money/index.js';
import { useHomes } from '../helpers/homes.js';

const t = useHomes();
const { h, p } = t;
const START = new Date('2026-12-14T09:00:00Z');
beforeEach(() => { h.clock.set(START); h.world.mandate = null; h.world.activeListings = []; h.world.openDeals = []; h.world.inspection = 'none'; t.shop.boosted = []; });
const HOUR = 3_600_000;
const RENTS = [100_000_000, 104_000_000, 101_000_000, 106_000_000, 102_000_000, 105_000_000, 103_000_000].map(kobo);
const point = (lat: number, lng: number) => sql`ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography` as never;
interface Card { id: string; sponsored: boolean; early_access: boolean; saved: boolean; renter_total: { amount: number }; annual_rent: { amount: number } }
type Set = Partial<typeof tables.listings.$inferInsert>;
const setup = async () => {
  const [owner, renter, areaId] = [await t.landlord(), await t.user('renter'), await t.newArea()];
  const live = (set: Set = {}) => t.live(owner.id, { areaId, ...set });
  const search = async (query = '', token = renter.token) => { const r = await p.get(`/v1/search?area_ids=${areaId}&${query}`, token); if (r.status !== 200) throw new Error(JSON.stringify(r.body)); return r.body as { data: Card[]; next_cursor: string | null }; };
  const ids = async (query = '', token = renter.token) => (await search(query, token)).data.map((c) => c.id);
  return { owner, renter, areaId, live, search, ids };
};

describe('early access', () => {
  it('[AT Early access][FR-7.1][R26] a renter without a pass sees a new home nowhere until the window ends; a pass holder sees it at once', async () => {
    const s = await setup();
    const until = new Date(START.getTime() + 24 * HOUR);
    const near = await s.live();
    const id = await s.live({ earlyAccessUntil: until });
    const pass = await t.user('renter');
    t.shop.give(pass.id, 'early_access');
    const slug = (await p.post(`/v1/homes/${id}/share-link`, {}, pass.token)).body.slug as string;
    const box = 'bbox=3.4,6.4,3.5,6.5';
    const seenBy = async (token: string) => ({
      search: (await s.ids('', token)).includes(id), map: ((await p.get(`/v1/search/map?area_ids=${s.areaId}&${box}`, token)).body.data as { count: number }[]).reduce((n, c) => n + c.count, 0) === 2,
      feed: ((await p.get(`/v1/feed?area_ids=${s.areaId}`, token)).body.data as Card[]).some((c) => c.id === id), similar: ((await p.get(`/v1/homes/${near}/similar`, token)).body.data as Card[]).some((c) => c.id === id),
      detail: (await p.get(`/v1/homes/${id}`, token)).status === 200, save: (await p.send('PUT', `/v1/saved/homes/${id}`, { token })).status === 204, report: (await p.post(`/v1/homes/${id}/report`, { reason: 'other' }, token)).status === 201,
    });
    const all = (seen: boolean) => ({ search: seen, map: seen, feed: seen, similar: seen, detail: seen, save: seen, report: seen });
    expect(await seenBy(s.renter.token)).toEqual(all(false));
    expect(await seenBy(pass.token)).toEqual(all(true));
    expect((await p.get(`/v1/public/listings/${slug}`)).code).toBe('NOT_FOUND');
    expect((await s.search('', pass.token)).data.find((c) => c.id === id)).toMatchObject({ early_access: true, saved: true });
    // The minute it ends, with no job having run.
    h.clock.set(until);
    expect(await seenBy(s.renter.token)).toEqual(all(true));
    expect((await p.get(`/v1/public/listings/${slug}`)).status).toBe(200);
    await t.services().jobs.releaseEarlyAccess();
    expect((await t.row(id)).earlyAccessUntil).toBeNull();
    expect(await t.events('listing.early_access_ended', id)).toHaveLength(1);
  });
  it('[FR-7.2] losing the pass hides the home again at once', async () => {
    const s = await setup();
    const id = await s.live({ earlyAccessUntil: new Date(START.getTime() + HOUR) });
    t.shop.give(s.renter.id, 'early_access');
    await p.send('PUT', `/v1/saved/homes/${id}`, { token: s.renter.token });
    expect(await s.ids()).toEqual([id]);
    t.shop.give(s.renter.id);
    expect(await s.ids()).toEqual([]);
    expect((await p.get('/v1/saved/homes', s.renter.token)).body.data).toEqual([]);
    expect((await p.get(`/v1/homes/${id}`, s.renter.token)).code).toBe('NOT_FOUND');
  });
});

describe('a home', () => {
  it('[AT Address reveal][R10][FR-6.1] gives only the area and an approximate pin until an inspection is confirmed, and takes them back', async () => {
    const s = await setup();
    const id = await s.live();
    const home = async () => (await p.get(`/v1/homes/${id}`, s.renter.token)).body as { location: { exact: boolean } };
    const hidden = await home();
    expect(hidden.location).toEqual({ exact: false, pin: { lat: 6.4492, lng: 3.4745 }, address_line: null });
    expect(JSON.stringify(hidden)).not.toMatch(/Admiralty|6\.4478|3\.4723/);
    h.world.inspection = 'confirmed';
    expect((await home()).location).toEqual({ exact: true, pin: { lat: 6.4478, lng: 3.4723 }, address_line: '14 Admiralty Way' });
    expect(JSON.stringify((await s.search()).data)).not.toMatch(/Admiralty|6\.4478/); // lists stay approximate
    h.world.inspection = 'none';
    expect((await home()).location.exact).toBe(false);
  });
  it('[FR-6.1][R13] shows what was checked and when, the price in full, and who is involved, with no phone or surname', async () => {
    const s = await setup();
    const agent = await t.user('agent');
    const id = await s.live({ showingMode: 'agent', agentId: agent.id, agentCommissionBps: 1_000, agentCommissionPayer: 'renter' });
    const b = (await p.get(`/v1/homes/${id}`, s.renter.token)).body;
    const total = add(kobo(b.annual_rent.amount as number), kobo(b.caution_deposit.amount as number), applyBps(kobo(b.annual_rent.amount as number), bps(1_000)), applyBps(kobo(b.annual_rent.amount as number), bps(200)));
    expect(b.renter_total.amount).toBe(total);
    expect(b.agent).toMatchObject({ id: agent.id, license_checked: false, rating: { count: 0 } });
    expect((b.checks as { kind: string; label: string }[]).map((c) => c.kind).sort()).toEqual(['identity', 'landlord_id', 'ownership', 'utility_bill']);
    expect(b.checks[0].label).toMatch(/checked on .*2026/);
    expect(JSON.stringify(b)).not.toMatch(/phone|\+234|last_name|minimum/);
  });
  it('[FR-6.1] a held or taken home still opens, a paused one doesn’t', async () => {
    const s = await setup();
    const id = await s.live();
    for (const [status, seen] of [['on_hold', 200], ['unavailable', 200], ['paused', 404], ['let', 404], ['in_review', 404]] as const) {
      await t.db().update(schema.listings).set({ status }).where(eq(schema.listings.id, id));
      expect((await p.get(`/v1/homes/${id}`, s.renter.token)).status, status).toBe(seen);
      expect(await s.ids(), status).toEqual([]);
    }
  });
  it('[FR-4.4] counts one view a day for each renter, without storing who', async () => {
    const s = await setup();
    const id = await s.live();
    const look = (token: string) => p.get(`/v1/homes/${id}`, token);
    await look(s.renter.token); await look(s.renter.token); await look((await t.user('renter')).token);
    const rows = await t.db().select().from(schema.listingActivity).where(eq(schema.listingActivity.listingId, id));
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toContain(s.renter.id);
  });
  it('[FR-6.2] similar homes are close in price, size and place, and never paid for', async () => {
    const s = await setup();
    const id = await s.live({ annualRent: kobo(200_000_000) });
    const same = await s.live({ annualRent: kobo(210_000_000) });
    const nextDoor = await s.live({ areaId: await t.newArea(), annualRent: kobo(200_000_000) });
    for (const set of [{ annualRent: kobo(270_000_000) }, { bedrooms: 4 }, { areaId: await t.newArea(), publicPin: point(6.6, 3.3) }, { status: 'paused' }] as Set[]) await s.live(set);
    t.shop.boosted = [nextDoor];
    const { data } = (await p.get(`/v1/homes/${id}/similar`, s.renter.token)).body as { data: Card[] };
    const mine = data.filter((c) => [same, nextDoor].includes(c.id));
    expect(mine.map((c) => [c.id, c.sponsored])).toEqual([[same, false], [nextDoor, false]]);
    expect(data[0]!.id).toBe(same);
  });
});

describe('search', () => {
  it('[FR-5.1] filters by price, rooms, features and checks', async () => {
    const s = await setup();
    const a = await s.live({ bedrooms: 1, bathrooms: 1, annualRent: kobo(100_000_000), features: ['parking', 'borehole'] });
    const b = await s.live({ bedrooms: 3, bathrooms: 3, annualRent: kobo(300_000_000), features: ['parking'] });
    const c = await s.live({ bedrooms: 4, bathrooms: 4, annualRent: kobo(500_000_000), features: [], checks: ['identity'] });
    for (const [query, found] of Object.entries({
      'rent_max=300000000': [a, b], 'rent_min=300000000': [b, c], 'bedrooms=1,4': [a, c], 'bathrooms=3': [b, c], 'features=parking': [a, b], 'features=parking,borehole': [a], 'checks=identity,ownership': [a, b], 'rent_min=1&bedrooms=3&bathrooms=4': [],
    })) expect((await s.ids(query)).sort(), query).toEqual([...found].sort());
  });
  it('[FR-5.1] finds an area, street, estate or word, even misspelt, but not a door number', async () => {
    const s = await setup();
    const id = await s.live({ searchText: 'Lekki Phase 1 Eti-Osa Fola Osibo Road Chevron Estate', title: 'Sunny duplex', description: 'With a rooftop garden.' });
    const other = await s.live({ searchText: 'Yaba Mainland Herbert Macaulay Way', title: 'Compact studio' });
    for (const q of ['Fola Osibo', 'fola osiboo', 'chevron estate', 'lekki', 'rooftop gardens', 'DUPLEX']) expect(await s.ids(`q=${encodeURIComponent(q)}`), q).toEqual([id]);
    expect(await s.ids('q=macaulay')).toEqual([other]);
    expect(await s.ids('q=%25%25')).toEqual([]); // not a wildcard
    expect(await s.ids(`q=${encodeURIComponent("'; DROP TABLE x --")}`)).toEqual([]);
  });
  it('[FR-5.3] price_mode=total filters, sorts and shows everything the renter would pay', async () => {
    const s = await setup();
    const agent = await t.user('agent');
    const terms = { showingMode: 'agent', agentId: agent.id, agentCommissionBps: 1_000, cautionDeposit: kobo(0) } as const;
    const direct = await s.live({ annualRent: kobo(105_000_000), cautionDeposit: kobo(0) }); // 105m
    const byRenter = await s.live({ ...terms, annualRent: kobo(100_000_000), agentCommissionPayer: 'renter' }); // 112m
    const byLandlord = await s.live({ ...terms, annualRent: kobo(101_000_100), agentCommissionPayer: 'landlord' }); // 103,020,102
    const { data } = await s.search('price_mode=total&sort=price_asc');
    expect(data.map((c) => [c.id, c.renter_total.amount])).toEqual([[byLandlord, 103_020_102], [direct, 105_000_000], [byRenter, 112_000_000]]);
    expect(await s.ids('price_mode=total&rent_max=105000000&sort=price_desc')).toEqual([direct, byLandlord]);
    expect(await s.ids('sort=price_asc')).toEqual([byRenter, byLandlord, direct]);
  });
  it('[FR-5.2] a refreshed home counts as new, and best_match follows the renter’s preferences', async () => {
    const s = await setup();
    const old = await s.live({ bedrooms: 3 });
    h.clock.advance(HOUR);
    const newer = await s.live({ bedrooms: 1 });
    expect(await s.ids()).toEqual([newer, old]);
    h.clock.advance(HOUR);
    await h.ctx.db.tx((tx) => h.ctx.ports.listings.touchRefreshed([old], h.clock.now(), tx));
    expect(await s.ids()).toEqual([old, newer]);
    expect(await s.ids('sort=best_match')).toEqual([newer, old]);
    await t.prefer(s.renter.id, { bedrooms: [3] });
    expect(await s.ids('sort=best_match')).toEqual([old, newer]);
  });
  it('[FR-5.1] keeps the last ten different searches', async () => {
    const s = await setup();
    for (let i = 1; i <= 11; i++) { h.clock.advance(1_000); await s.ids(`rent_max=${i}00`); }
    h.clock.advance(1_000);
    await s.ids('rent_max=500&bbox=3.4,6.4,3.5,6.5');
    const { data } = (await p.get('/v1/search/recent', s.renter.token)).body as { data: { criteria: { rent_max: number } }[] };
    expect(data.map((x) => x.criteria.rent_max / 100)).toEqual([5, 11, 10, 9, 8, 7, 6, 4, 3, 2]);
  });
});

describe('paid placement', () => {
  for (const sort of ['recent', 'price_asc', 'best_match']) {
    it(`[FR-5.4] at most 1 sponsored home in any 5 results across pages, each home once (${sort})`, async () => {
      const s = await setup();
      const homes: string[] = [];
      for (let i = 0; i < 23; i++) { h.clock.advance(1_000); homes.push(await s.live({ annualRent: RENTS[i % 7]! })); }
      t.shop.boosted = [...homes.slice(0, 8), newId()]; // more than the places there are
      const seen: Card[] = [];
      let cursor: string | null = null;
      do {
        const page: { data: Card[]; next_cursor: string | null } = await s.search(`sort=${sort}&limit=4${cursor ? `&cursor=${cursor}` : ''}`);
        expect(page.data.length).toBeGreaterThan(0);
        seen.push(...page.data);
        cursor = page.next_cursor;
      } while (cursor);
      expect(seen.map((c) => c.id).sort()).toEqual([...homes].sort());
      for (let i = 0; i + 5 <= seen.length; i++) expect(seen.slice(i, i + 5).filter((c) => c.sponsored).length).toBeLessThanOrEqual(1);
      expect(seen.filter((c) => c.sponsored)).toHaveLength(5);
      expect(seen.filter((c) => c.sponsored).every((c) => t.shop.boosted.includes(c.id))).toBe(true);
      const rents = seen.filter((c) => !c.sponsored).map((c) => c.annual_rent.amount);
      if (sort === 'price_asc') expect(rents).toEqual([...rents].sort((a, b) => a - b)); // the leftover boosted ones keep their own place
    });
  }
  it('[FR-5.4] a boost doesn’t get round the filters or early access', async () => {
    const s = await setup();
    const shown = [await s.live(), await s.live()];
    t.shop.boosted = [await s.live({ bedrooms: 4 }), await s.live({ earlyAccessUntil: new Date(START.getTime() + HOUR) })];
    const { data } = await s.search('bedrooms=2');
    expect(data.map((c) => c.id).sort()).toEqual([...shown].sort());
    expect(data.some((c) => c.sponsored)).toBe(false);
  });
});

describe('the map', () => {
  it('[FR-5.5][R10] groups by the public pin, and gives an ID only for a home on its own', async () => {
    const s = await setup();
    // The real pin is outside the box, the public one inside, and the other way round.
    const inside = await s.live({ publicPin: point(6.4401, 3.4001), pin: point(6.4399, 3.3999) });
    await s.live({ publicPin: point(6.4399, 3.3999), pin: point(6.4401, 3.4001) });
    const map = async (box: string) => (await p.get(`/v1/search/map?area_ids=${s.areaId}&bbox=${box}`, s.renter.token)).body.data as { count: number; lat: number; lng: number; home_id: string | null }[];
    expect(await map('3.4,6.44,3.401,6.441')).toEqual([expect.objectContaining({ count: 1, lat: 6.4401, lng: 3.4001, home_id: inside })]);
    const wide = await map('2.7,6.3,4.3,6.7');
    expect(wide.reduce((n, c) => n + c.count, 0)).toBe(2);
    if (wide.length === 1) expect(wide[0]!.home_id).toBeNull();
  });
});

describe('picked for you', () => {
  it('[FR-5.2] uses preferences and saved searches, and says when it has neither', async () => {
    const s = await setup();
    const get = async () => (await p.get('/v1/picked-for-you', s.renter.token)).body as { data: Card[]; needs_preferences: boolean };
    expect(await get()).toEqual({ data: [], needs_preferences: true });
    const [both, one] = [await s.live({ bedrooms: 3 }), await s.live({ bedrooms: 1 })];
    await t.prefer(s.renter.id, { areas: [s.areaId] });
    await p.post('/v1/saved/searches', { name: 'Three beds', criteria: { area_ids: [s.areaId], bedrooms: [3] } }, s.renter.token);
    const r = await get();
    expect(r.needs_preferences).toBe(false);
    expect(r.data.map((c) => c.id)).toEqual([both, one]);
  });
});

describe('sharing', () => {
  it('[FR-6.4][A22] the public preview has the title, area, rent, photos and checks, and nothing else', async () => {
    const s = await setup();
    const id = await s.live();
    const link = async () => (await p.post(`/v1/homes/${id}/share-link`, {}, s.renter.token)).body as { slug: string; url: string };
    const { slug, url } = await link();
    expect((await link()).slug).toBe(slug);
    expect(url).toMatch(new RegExp(`/h/${slug}$`));
    expect(slug).not.toMatch(/bright|flat/);
    const r = await p.get(`/v1/public/listings/${slug}`);
    expect(Object.keys(r.body as object).sort()).toEqual(['annual_rent', 'area_name', 'checks', 'photos', 'status', 'title']);
    expect(JSON.stringify(r.body)).not.toMatch(new RegExp(`Admiralty|pin|agent|${id}`));
    await t.db().update(schema.listings).set({ status: 'paused' }).where(eq(schema.listings.id, id));
    expect((await p.get(`/v1/public/listings/${slug}`)).code).toBe('NOT_FOUND');
    expect((await p.get('/v1/public/listings/2222222222222222')).code).toBe('NOT_FOUND');
  });
  it('[ERR RATE_LIMITED] slows down someone guessing links', async () => {
    const headers = { 'x-forwarded-for': '102.89.1.77' };
    const last = await Promise.all(Array.from({ length: 61 }, () => p.send('GET', '/v1/public/listings/2222222222222222', { headers })));
    const limited = last.filter((r) => r.status === 429);
    expect(limited.length).toBeGreaterThan(0);
    expect(limited[0]!.body.error.details.retry_after).toBeGreaterThan(0);
  });
});

describe('reporting', () => {
  it('[FR-6.3] a second report from the same renter is the first one', async () => {
    const s = await setup();
    const id = await s.live();
    const send = () => p.post(`/v1/homes/${id}/report`, { reason: 'asked_to_pay_outside', details: 'Wanted a transfer first.' }, s.renter.token);
    const [a, b] = [await send(), await send()];
    expect([a.status, b.body.id]).toEqual([201, a.body.id]);
    const events = await t.events('listing.reported', id);
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0]!.payload)).not.toMatch(new RegExp(`transfer|${s.renter.id}`));
  });
});

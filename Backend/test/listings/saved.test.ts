import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { schema } from '../../src/platform/db/index.js';
import { newId } from '../../src/platform/ids.js';
import { kobo } from '../../src/platform/money/index.js';
import { useHomes } from '../helpers/homes.js';

const t = useHomes({ workers: false }); // alerts are run by hand, to count them
const { h, p } = t;
const START = new Date('2026-12-14T09:00:00Z');
const HOUR = 3_600_000;
beforeEach(() => { h.clock.set(START); h.world.mandate = null; h.world.openDeals = []; });
const alerts = async (type: string, user: string) => (await t.events(type)).filter((e) => e.payload['user_id'] === user);
const save = async (token: string, criteria: object, alert_mode = 'instant') => { const r = await p.post('/v1/saved/searches', { name: 'Mine', criteria, alert_mode }, token); if (r.status !== 201) throw new Error(JSON.stringify(r.body)); return r.body.id as string; };
const search = async (token: string) => ((await p.get('/v1/saved/searches', token)).body.data as { id: string; new_matches: number; paused: boolean }[])[0]!;

describe('saved homes', () => {
  it('[FR-5.6] shows a changed rent, a home in your deals, and one no longer available, without unreviewed edits', async () => {
    const [owner, renter] = [await t.landlord(), await t.user('renter')];
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) { ids.push(await t.live(owner.id, { annualRent: kobo(200_000_000) })); h.clock.advance(1_000); expect((await p.send('PUT', `/v1/saved/homes/${ids[i]!}`, { token: renter.token })).status).toBe(204); }
    const [changed, inDeal, gone] = ids as [string, string, string];
    await t.db().update(schema.listings).set({ annualRent: kobo(210_000_000) }).where(eq(schema.listings.id, changed));
    await h.ctx.db.tx(async (tx) => { const { store } = t.services(); await store.snapshot(tx, await store.lock(tx, changed)); });
    h.world.openDeals = [{ id: newId(), listingId: inDeal, renterId: renter.id, status: 'INQUIRY' }];
    await t.patch(owner.token, gone, { annual_rent: 900_000_000, title: 'Not reviewed yet' });
    const { data } = (await p.get('/v1/saved/homes', renter.token)).body;
    expect(data).toMatchObject([
      { id: gone, availability: 'no_longer_available', title: 'Bright flat near the park', annual_rent: { amount: 200_000_000 }, rent_when_saved: null, in_your_deals: false },
      { id: inDeal, availability: 'live', in_your_deals: true, rent_when_saved: null }, { id: changed, annual_rent: { amount: 210_000_000 }, rent_when_saved: { amount: 200_000_000 } },
    ]);
    const first = (await p.get('/v1/saved/homes?limit=2', renter.token)).body;
    expect((await p.get(`/v1/saved/homes?limit=2&cursor=${first.next_cursor}`, renter.token)).body.data.map((x: { id: string }) => x.id)).toEqual([changed]); // eslint-disable-line @typescript-eslint/no-unsafe-call
  });
  it('[FR-5.6] saving twice is saving once, a held home can be saved, a paused one can’t, and saves survive', async () => {
    const [owner, renter] = [await t.landlord(), await t.user('renter')];
    const id = await t.live(owner.id);
    const status = (s: string) => t.db().update(schema.listings).set({ status: s }).where(eq(schema.listings.id, id));
    const put = () => p.send('PUT', `/v1/saved/homes/${id}`, { token: renter.token });
    await status('paused');
    expect((await put()).code).toBe('NOT_FOUND');
    await status('on_hold');
    expect([(await put()).status, (await put()).status]).toEqual([204, 204]);
    expect(await t.db().select().from(schema.listingActivity).where(eq(schema.listingActivity.listingId, id))).toHaveLength(1);
    await status('paused');
    const list = async () => (await p.get('/v1/saved/homes', renter.token)).body.data as { availability: string }[];
    expect(await list()).toMatchObject([{ availability: 'no_longer_available' }]);
    for (let i = 0; i < 2; i++) expect((await p.send('DELETE', `/v1/saved/homes/${id}`, { token: renter.token })).status).toBe(204);
    expect(await list()).toEqual([]);
  });
});

describe('saved searches', () => {
  it('[FR-5.7] sends an instant alert once, only for homes that fit', async () => {
    const [owner, renter, area] = [await t.landlord(), await t.user('renter'), await t.newArea()];
    const id = await save(renter.token, { area_ids: [area], rent_max: 250_000_000, bedrooms: [2, 3], checks: ['ownership'] });
    const { match } = t.services().saved;
    for (const set of [{ areaId: area, bedrooms: 1 }, { areaId: area, annualRent: kobo(260_000_000) }, { areaId: await t.newArea() }, { areaId: area, checks: ['identity'] }, { areaId: area, status: 'paused' }]) await match(await t.live(owner.id, set));
    expect(await alerts('saved_search.match', renter.id)).toEqual([]);
    const home = await t.live(owner.id, { areaId: area });
    h.clock.advance(1_000);
    await Promise.all([match(home), match(home)]);
    const sent = await alerts('saved_search.match', renter.id);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ audience: [renter.id], payload: { search_id: id, mode: 'instant', listing_ids: [home], total: 1 } });
  });
  it('[FR-5.7][FR-7.2][AT Early access] alerts pass holders during early access and everyone else when it ends', async () => {
    const [owner, renter, holder, area] = [await t.landlord(), await t.user('renter'), await t.user('renter'), await t.newArea()];
    t.shop.give(holder.id, 'early_access');
    await save(renter.token, { area_ids: [area] });
    await save(holder.token, { area_ids: [area] }, 'daily'); // a pass holder hears at once either way
    const home = await t.live(owner.id, { areaId: area, earlyAccessUntil: new Date(START.getTime() + 24 * HOUR) });
    h.clock.advance(1_000);
    const { saved, jobs } = t.services();
    await saved.match(home);
    expect([(await alerts('early_access.new_home', holder.id)).length, (await alerts('early_access.new_home', renter.id)).length, (await alerts('saved_search.match', renter.id)).length]).toEqual([1, 0, 0]);
    expect((await search(renter.token)).new_matches).toBe(0);
    h.clock.advance(24 * HOUR);
    await jobs.releaseEarlyAccess();
    await saved.match(home);
    await saved.daily();
    expect((await alerts('saved_search.match', renter.id)).length).toBe(1);
    expect((await alerts('saved_search.match', holder.id)).length).toBe(0); // told already
  });
  it('[FR-5.7] sums a day up in one message, leaving out homes that have gone', async () => {
    const [owner, renter, area] = [await t.landlord(), await t.user('renter'), await t.newArea()];
    const id = await save(renter.token, { area_ids: [area] }, 'daily');
    const { saved } = t.services();
    const homes: string[] = [];
    for (let i = 0; i < 3; i++) { h.clock.advance(1_000); homes.push(await t.live(owner.id, { areaId: area })); await saved.match(homes[i]!); }
    expect((await search(renter.token)).new_matches).toBe(3);
    await t.db().update(schema.listings).set({ status: 'paused' }).where(eq(schema.listings.id, homes[0]!));
    await saved.daily(); await saved.daily();
    const sent = await alerts('saved_search.match', renter.id);
    expect(sent.map((e) => e.payload)).toEqual([{ search_id: id, user_id: renter.id, mode: 'daily', listing_ids: [homes[2], homes[1]], total: 2 }]);
    expect((await search(renter.token)).new_matches).toBe(2);
    expect((await p.send('PATCH', `/v1/saved/searches/${id}`, { token: renter.token, body: { opened: true } })).body.new_matches).toBe(0);
  });
  it('[FR-5.7] a paused search sends nothing, a changed one starts again, and there is a limit', async () => {
    const [owner, renter, area] = [await t.landlord(), await t.user('renter'), await t.newArea()];
    const id = await save(renter.token, { area_ids: [area] });
    const change = (body: object) => p.send('PATCH', `/v1/saved/searches/${id}`, { token: renter.token, body });
    const { saved } = t.services();
    expect((await change({ paused: true })).body.paused).toBe(true);
    h.clock.advance(1_000);
    await saved.match(await t.live(owner.id, { areaId: area }));
    expect(await alerts('saved_search.match', renter.id)).toEqual([]);
    await change({ paused: false });
    await saved.match(await t.live(owner.id, { areaId: area }));
    expect((await search(renter.token)).new_matches).toBe(1);
    expect((await change({ criteria: { area_ids: [area], bedrooms: [4] } })).body).toMatchObject({ new_matches: 0, criteria: { bedrooms: [4] } });
    expect((await change({ criteria: { area_ids: [newId()] } })).code).toBe('VALIDATION_FAILED');
    for (let i = 0; i < 19; i++) await save(renter.token, {});
    expect((await p.post('/v1/saved/searches', { name: 'One more', criteria: {} }, renter.token)).code).toBe('VALIDATION_FAILED');
  });
});

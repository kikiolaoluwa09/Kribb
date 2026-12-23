import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { Uuid } from '../../src/contracts/index.js';
import { schema } from '../../src/platform/db/index.js';
import { HOURS } from '../clock.js';
import { offerBody, useRooms } from '../helpers/rooms.js';

const t = useRooms();
const { p, h } = t;
const bid = (dealId: Uuid, naira: number, token: string, more: object = {}) => p.post(`/v1/deals/${dealId}/bids`, offerBody(naira, more), token);
const act = (what: 'accept' | 'withdraw', dealId: Uuid, bidId: Uuid, token: string, headers = {}) => p.post(`/v1/deals/${dealId}/bids/${bidId}/${what}`, {}, token, { headers });
const rows = (dealId: Uuid) => t.db().select().from(schema.bids).where(eq(schema.bids.dealId, dealId)).orderBy(schema.bids.number);
const statuses = async (dealId: Uuid) => (await rows(dealId)).map((b) => b.status);

describe('offering', () => {
  it('[E16][AT Offer floor][R23][FR-9.4][ERR OFFER_BELOW_FLOOR] rejects an offer below 75% of listed rent, from either side', async () => {
    const d = await t.withAgent();
    const low = await bid(d.dealId, 1_750_000, d.renter.token);
    expect(low).toMatchObject({ status: 422, code: 'OFFER_BELOW_FLOOR', body: { error: { details: { min_amount: { amount: 180_000_000, display: '₦1,800,000' } } } } });
    expect((await t.deal(d.dealId)).status).toBe('INQUIRY');
    expect((await bid(d.dealId, 1_800_000, d.renter.token)).body).toMatchObject({ bid: { number: 1, side: 'renter', status: 'active' }, deal: { status: 'NEGOTIATING' } });
    expect((await bid(d.dealId, 1_799_999, d.agent.token)).code).toBe('OFFER_BELOW_FLOOR');
    expect((await bid(d.dealId, 1_800_000, d.agent.token)).body.bid).toMatchObject({ number: 2, side: 'landlord_side' });
  });

  it('[T1][T2][FR-9.1] an offer can open the deal, and one that is refused opens nothing', async () => {
    const id = await t.live((await t.landlord()).id);
    const renter = await t.user('renter');
    const open = (naira: number) => p.post(`/v1/homes/${id}/deals`, { kind: 'offer', ...offerBody(naira) }, renter.token);
    expect((await open(1_000_000)).code).toBe('OFFER_BELOW_FLOOR');
    expect((await p.get('/v1/me/deals', renter.token)).body.data).toEqual([]);
    expect((await open(2_300_000)).body.status).toBe('NEGOTIATING');
  });

  it('[E17][R9][FR-9.4] takes an offer below the private minimum and tells only the landlord', async () => {
    const d = await t.withAgent({ privateMinimum: 211_111_100 as never });
    const [below, above] = [await bid(d.dealId, 2_000_000, d.renter.token), await bid(d.dealId, 2_200_000, d.renter.token)];
    const strip = ({ body }: typeof below) => { const { id, number, annual_rent, ...rest } = body.bid as Record<string, unknown>; void [id, number, annual_rent]; return rest; };
    expect(strip(below)).toEqual(strip(above));
    const gaps = async (token: string) => ((await t.view(d.dealId, token)).bids as { below_private_minimum?: { amount: number } | null }[]).map((b) => b.below_private_minimum);
    expect(await gaps(d.owner.token)).toEqual([expect.objectContaining({ amount: 11_111_100 }), null]);
    const everything = [below.body, above.body, await t.view(d.dealId, d.renter.token), await t.view(d.dealId, d.agent.token), (await p.get(`/v1/deals/${d.dealId}/messages`, d.agent.token)).body, (await t.events('bid.created', d.dealId)).map((e) => e.payload), (await t.db().select().from(schema.idempotencyKeys)).map((k) => k.response)];
    expect(JSON.stringify(everything)).not.toMatch(/2111111|11111100|minimum/);
  });

  it('[FR-9.3][R24] checks the date and the reply window, and an agent can’t offer for the renter', async () => {
    const d = await t.direct();
    const field = async (more: object) => (await bid(d.dealId, 2_300_000, d.renter.token, more)).body.error?.details.fields as object | undefined;
    expect(await field({ move_in_on: '2026-12-14' })).toHaveProperty('move_in_on');
    expect(await field({ move_in_on: '2027-06-13' })).toHaveProperty('move_in_on');
    expect((await bid(d.dealId, 2_300_000, d.renter.token, { reply_within_hours: 12 })).code).toBe('VALIDATION_FAILED');
    expect((await bid(d.dealId, 2_300_000, d.owner.token)).code).toBe('STATE_CHANGED'); // nothing to counter yet
    expect((await bid(d.dealId, 2_300_000, d.renter.token, { move_in_on: '2027-06-12', note: 'Call 08031234541' })).status).toBe(201);
    expect((await rows(d.dealId))[0]!.note).toBe('Call 08•• ••• ••41');
  });

  it('[G-12] a home that isn’t open to offers takes only its listed rent', async () => {
    const d = await t.direct({ openToOffers: false });
    expect(await bid(d.dealId, 2_300_000, d.renter.token)).toMatchObject({ code: 'VALIDATION_FAILED', body: { error: { details: { fields: { annual_rent: expect.any(String) } } } } });
    expect((await bid(d.dealId, 2_400_000, d.renter.token)).status).toBe(201);
  });

  it('[R18][ERR LISTING_HELD] takes no new offers while the home is held for someone else', async () => {
    const d = await t.direct();
    await t.db().update(schema.listings).set({ status: 'on_hold' }).where(eq(schema.listings.id, d.id));
    expect((await bid(d.dealId, 2_300_000, d.renter.token)).code).toBe('LISTING_HELD');
  });

  it('[FR-9.3] two bids at once are numbered in order, with one active', async () => {
    const d = await t.withAgent();
    await t.ok(bid(d.dealId, 2_000_000, d.renter.token));
    const sent = await Promise.all([bid(d.dealId, 2_100_000, d.renter.token), bid(d.dealId, 2_350_000, d.agent.token), bid(d.dealId, 2_300_000, d.owner.token)]);
    expect(sent.map((r) => r.status)).toEqual([201, 201, 201]);
    expect((await rows(d.dealId)).map((b) => [b.number, b.status])).toEqual([[1, 'superseded'], [2, 'superseded'], [3, 'superseded'], [4, 'active']]);
  });
});

describe('accepting', () => {
  it('[AT Only landlord accepts][R12][ERR ONLY_LANDLORD_ACCEPTS] an agent can’t accept an offer, or a counter', async () => {
    const d = await t.withAgent();
    const offer = (await t.ok(bid(d.dealId, 2_300_000, d.renter.token))).bid.id as Uuid;
    expect(await act('accept', d.dealId, offer, d.agent.token)).toMatchObject({ status: 403, code: 'ONLY_LANDLORD_ACCEPTS' });
    const counter = (await t.ok(bid(d.dealId, 2_350_000, d.agent.token))).bid.id as Uuid;
    expect((await act('accept', d.dealId, counter, d.agent.token)).code).toBe('ONLY_LANDLORD_ACCEPTS');
    expect((await t.deal(d.dealId)).status).toBe('NEGOTIATING');
  });

  it('[T5][FR-9.5] accepting builds the terms in the same step, and fails as a whole', async () => {
    const d = await t.direct();
    const offer = (await t.ok(bid(d.dealId, 2_300_000, d.renter.token))).bid.id as Uuid;
    expect((await act('accept', d.dealId, offer, d.renter.token)).code).toBe('ROLE_NOT_ALLOWED'); // their own
    h.world.termsFail = true;
    expect((await act('accept', d.dealId, offer, d.owner.token)).status).toBe(500);
    h.world.termsFail = false;
    expect([(await t.deal(d.dealId)).status, await statuses(d.dealId)]).toEqual(['NEGOTIATING', ['active']]);
    const version = (await t.deal(d.dealId)).version;
    expect((await act('accept', d.dealId, offer, d.owner.token, { 'if-match': String(version - 1) })).code).toBe('VERSION_CONFLICT');
    expect((await act('accept', d.dealId, offer, d.owner.token, { 'if-match': String(version) })).body).toMatchObject({ bid: { status: 'accepted' }, deal: { status: 'TERMS_PENDING_LANDLORD' } });
    expect(await t.deal(d.dealId)).toMatchObject({ moveInOn: '2027-01-15' });
    expect(h.world.termsBuilt).toContain(d.dealId);
    expect(await h.ctx.ports.deals.acceptedBid(d.dealId)).toEqual({ annualRent: 230_000_000, moveInOn: '2027-01-15' });
    expect((await act('accept', d.dealId, offer, d.owner.token)).code).toBe('BID_NOT_ACTIVE');
    expect((await bid(d.dealId, 2_400_000, d.renter.token)).code).toBe('STATE_CHANGED');
  });

  it('[ERR OFFER_EXPIRED][ERR BID_NOT_ACTIVE][FR-9.3] an expired bid can’t be accepted in the minute before the job, or after it', async () => {
    const at = h.clock.now();
    const d = await t.direct();
    const first = (await t.ok(bid(d.dealId, 2_200_000, d.renter.token))).bid.id as Uuid;
    const offer = (await t.ok(bid(d.dealId, 2_300_000, d.renter.token, { reply_within_hours: 24 }))).bid.id as Uuid;
    expect((await act('accept', d.dealId, first, d.owner.token)).code).toBe('BID_NOT_ACTIVE');
    h.clock.advance(21 * HOURS);
    await t.room().bids.remind();
    await t.room().bids.remind();
    expect(await t.events('bid.expiring', d.dealId)).toHaveLength(1);
    h.clock.advance(3 * HOURS);
    const owner = h.sessions.user(d.owner.id, 'landlord');
    expect(await t.view(d.dealId, owner)).toMatchObject({ active_bid: null, next_action: null });
    expect((await act('accept', d.dealId, offer, owner)).code).toBe('OFFER_EXPIRED');
    await t.room().bids.expireDue();
    expect(await statuses(d.dealId)).toEqual(['superseded', 'expired']);
    expect((await act('accept', d.dealId, offer, owner)).code).toBe('OFFER_EXPIRED');
    expect(await t.events('bid.expired', d.dealId)).toHaveLength(1);
    h.clock.set(at);
  });
});

describe('withdrawing', () => {
  it('[AT Withdraw offer][FR-9.3] puts the previous bid back and tells both sides', async () => {
    const d = await t.withAgent();
    const one = (await t.ok(bid(d.dealId, 2_100_000, d.renter.token))).bid.id as Uuid;
    const two = (await t.ok(bid(d.dealId, 2_350_000, d.agent.token))).bid.id as Uuid;
    expect((await act('withdraw', d.dealId, two, d.renter.token)).code).toBe('ROLE_NOT_ALLOWED');
    expect((await act('withdraw', d.dealId, two, d.agent.token)).body).toMatchObject({ bid: { status: 'withdrawn' }, restored: { id: one, number: 1, status: 'active' } });
    const [event] = await t.events('bid.withdrawn', d.dealId);
    expect(event!.payload).toMatchObject({ bid_id: two, restored_bid_id: one });
    expect(event!.audience).toEqual(expect.arrayContaining([d.renter.id, d.owner.id, d.agent.id]));
  });

  it('[E24][FR-9.3] leaves the talks open with nothing on the table when there is no bid to go back to', async () => {
    const at = h.clock.now();
    const d = await t.direct();
    await t.ok(bid(d.dealId, 2_100_000, d.renter.token, { reply_within_hours: 24 }));
    h.clock.advance(20 * HOURS);
    const two = (await t.ok(bid(d.dealId, 2_200_000, h.sessions.user(d.renter.id, 'renter')))).bid.id as Uuid;
    h.clock.advance(5 * HOURS);
    const renter = h.sessions.user(d.renter.id, 'renter');
    expect((await act('withdraw', d.dealId, two, renter)).body).toMatchObject({ restored: null, deal: { status: 'NEGOTIATING' } });
    expect(await t.view(d.dealId, renter)).toMatchObject({ active_bid: null, next_action: 'make_offer' });
    h.clock.set(at);
  });

  it('[T5][FR-9.3] accept and withdraw at the same moment: exactly one wins', async () => {
    for (let i = 0; i < 4; i++) {
      const d = await t.direct();
      const offer = (await t.ok(bid(d.dealId, 2_300_000, d.renter.token))).bid.id as Uuid;
      const both = await Promise.all([act('accept', d.dealId, offer, d.owner.token), act('withdraw', d.dealId, offer, d.renter.token)]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
      const won = both[0].status === 200;
      expect([(await t.deal(d.dealId)).status, await statuses(d.dealId)]).toEqual(won ? ['TERMS_PENDING_LANDLORD', ['accepted']] : ['NEGOTIATING', ['withdrawn']]);
    }
  });

  it('[T4][T30] passing closes the offer on the table', async () => {
    const d = await t.direct();
    await t.ok(bid(d.dealId, 2_300_000, d.renter.token));
    await t.ok(p.post(`/v1/deals/${d.dealId}/pass`, {}, d.renter.token));
    expect(await statuses(d.dealId)).toEqual(['closed']);
  });
});

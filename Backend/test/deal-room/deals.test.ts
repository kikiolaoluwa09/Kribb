import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema } from '../../src/platform/db/index.js';
import { DAYS } from '../clock.js';
import { useRooms } from '../helpers/rooms.js';

const t = useRooms();
const { p, h } = t;
interface Card { id: string; priority: boolean }
interface Member { role: string; phone?: string }
const cards = async (token: string, query = ''): Promise<Card[]> => (await p.get(`/v1/me/deals${query}`, token)).body.data as Card[];
const members = async (id: string, token: string): Promise<Member[]> => (await t.view(id, token)).participants as Member[];
const ask = (id: string, token: string) => p.post(`/v1/homes/${id}/deals`, { kind: 'question', message: 'Is it still free?' }, token);
const say = (id: string, text: string, token: string) => p.post(`/v1/deals/${id}/messages`, { text }, token);
const setDeal = (id: string, set: Partial<typeof schema.deals.$inferInsert>) => t.db().update(schema.deals).set(set).where(eq(schema.deals.id, id));
const setHome = (id: string, set: Partial<typeof schema.listings.$inferInsert>) => t.db().update(schema.listings).set(set).where(eq(schema.listings.id, id));

describe('opening', () => {
  it('[T1][FR-9.1][ERR DEAL_ALREADY_OPEN] opens one deal for each renter and home, with the agent in it', async () => {
    const d = await t.withAgent();
    expect(await t.deal(d.dealId)).toMatchObject({ status: 'INQUIRY', renterId: d.renter.id, landlordId: d.owner.id, agentId: d.agent.id, mandateId: d.mandateId });
    expect((await members(d.dealId, d.agent.token)).map((x) => x.role).sort()).toEqual(['agent', 'landlord', 'renter']);
    expect(await ask(d.id, d.renter.token)).toMatchObject({ code: 'DEAL_ALREADY_OPEN', body: { error: { details: { deal_id: d.dealId } } } });
  });

  it('[T1][FR-9.1] two taps at once open one deal', async () => {
    const id = await t.live((await t.landlord()).id);
    const renter = await t.user('renter');
    const sent = await Promise.all([ask(id, renter.token), ask(id, renter.token)]);
    expect(sent.map((x) => x.status).sort()).toEqual([201, 409]);
    expect(sent.find((x) => x.status === 409)!.code).toBe('DEAL_ALREADY_OPEN');
  });

  it('[FR-9.1] during early access only pass holders may open one, and they are answered first', async () => {
    const owner = await t.landlord();
    const id = await t.live(owner.id, { earlyAccessUntil: new Date(h.clock.now().getTime() + 1 * DAYS) });
    const [holder, plain] = [await t.user('renter'), await t.user('renter')];
    t.shop.give(holder.id, 'early_access');
    expect((await ask(id, plain.token)).status).toBeGreaterThanOrEqual(400);
    const first = await t.asked({ id }, holder);
    await setHome(id, { earlyAccessUntil: null });
    const second = await t.asked({ id }, plain);
    await t.ok(say(second.dealId, 'Hello again', plain.token));
    const list = await cards(owner.token);
    expect(list.map((x) => [x.id, x.priority])).toEqual([[first.dealId, true], [second.dealId, false]]);
    expect((await p.get('/v1/me/deals', holder.token)).body.data[0]).not.toHaveProperty('priority');
    const paged = await p.get('/v1/me/deals?limit=1', owner.token);
    expect((await cards(owner.token, `?limit=1&cursor=${paged.body.next_cursor}`)).map((x) => x.id)).toEqual([second.dealId]);
  });

  it('[R18][ERR LISTING_HELD] a home held for another renter takes no new deals, but old ones can talk', async () => {
    const d = await t.direct();
    await setHome(d.id, { status: 'on_hold' });
    expect((await ask(d.id, (await t.user('renter')).token)).code).toBe('LISTING_HELD');
    expect((await say(d.dealId, 'Is it gone?', d.renter.token)).status).toBe(201);
  });
});

describe('chat', () => {
  it('[FR-9.6][R10] hides a phone number from everyone, keeps the original encrypted, and returns it only to a case', async () => {
    const d = await t.withAgent();
    const typed = 'Ring me: 0803 123 4541';
    const sent = await say(d.dealId, typed, d.renter.token);
    expect(sent.body).toMatchObject({ text: 'Ring me: 08•• ••• ••41', contacts_hidden: true });
    for (const who of [d.renter, d.owner, d.agent]) {
      const seen = JSON.stringify((await p.get(`/v1/deals/${d.dealId}/messages`, who.token)).body);
      expect(seen).toContain('08•• ••• ••41');
      expect(seen).not.toMatch(/0803|original/);
    }
    expect(JSON.stringify((await t.events('deal.message.created', d.dealId)).map((e) => e.payload))).not.toMatch(/Ring me|0803/);
    const [row] = await t.db().select().from(schema.dealMessages).where(eq(schema.dealMessages.id, sent.body.id));
    expect(row!.originalEnc!.toString('utf8')).not.toContain('0803');
    expect((await h.ctx.ports.deals.messagesForCase(d.dealId)).find((m) => m.masked)?.text).toBe(typed);
    await setDeal(d.dealId, { status: 'FUNDED' });
    expect((await say(d.dealId, typed, d.renter.token)).body).toMatchObject({ text: typed, contacts_hidden: false });
  });

  it('[FR-9.5][T4][FR-9.8] passing closes the deal, and its chat can be read for 90 days', async () => {
    const at = h.clock.now();
    const d = await t.direct();
    expect((await p.post(`/v1/deals/${d.dealId}/pass`, { reason: 'Too small' }, d.renter.token)).body.status).toBe('CLOSED_PASSED');
    expect((await say(d.dealId, 'Wait', d.owner.token)).code).toBe('STATE_CHANGED');
    expect((await cards(d.owner.token, '?state=completed')).map((x) => x.id)).toContain(d.dealId);
    const read = () => p.get(`/v1/deals/${d.dealId}/messages`, d.owner.token);
    const chat = await read();
    expect(chat.status).toBe(200);
    expect(JSON.stringify(chat.body)).not.toContain('Too small');
    h.clock.advance(90 * DAYS);
    const late = h.sessions.user(d.owner.id, 'landlord');
    expect((await p.get(`/v1/deals/${d.dealId}/messages`, late)).code).toBe('NOT_FOUND');
    h.clock.set(at);
    // They may start again.
    expect((await ask(d.id, d.renter.token)).status).toBe(201);
  });
});

describe('what each person sees', () => {
  it('[FR-9.2][R10][R9] shows the stage and next step for each role, with no phone, exact place or minimum', async () => {
    const d = await t.withAgent({ privateMinimum: 211_111_100 as never });
    const [renter, agent, owner] = [await t.view(d.dealId, d.renter.token), await t.view(d.dealId, d.agent.token), await t.view(d.dealId, d.owner.token)];
    expect(renter).toMatchObject({ stage: 'inspect', next_action: 'book_inspection', location: { exact: false, address_line: null } });
    expect(agent.location).toMatchObject({ exact: true, address_line: '14 Admiralty Way' });
    expect(owner.location.exact).toBe(true);
    expect(JSON.stringify(renter)).not.toMatch(/Admiralty|6\.4478|3\.4723/);
    for (const page of [renter, agent]) expect(JSON.stringify(page)).not.toMatch(/2111111|minimum/);
    for (const page of [renter, agent, owner]) expect(JSON.stringify(page)).not.toContain('"phone"');
  });

  it('[FR-9.7][R10] shows phone numbers once payment is confirmed, and hides them after a refund', async () => {
    const [owner, renter] = [await p.person('landlord'), await p.person('renter')];
    const r = { id: renter.id, token: h.sessions.user(renter.id, 'renter') };
    const id = await t.live(owner.id);
    const { dealId } = await t.asked({ id }, r);
    const phone = async () => (await members(dealId, r.token)).find((x) => x.role === 'landlord')?.phone;
    expect(await phone()).toBeUndefined();
    await setDeal(dealId, { status: 'FUNDED' });
    expect(await phone()).toBe(owner.phone);
    await setDeal(dealId, { status: 'REFUNDED' });
    expect(await phone()).toBeUndefined();
  });

  it('[E7][FR-8.6][ERR NOT_A_PARTY] an agent whose mandate ends loses the deal at once, everywhere', async () => {
    const d = await t.withAgent();
    await t.ok(p.post(`/v1/mandates/${d.mandateId}/end`, {}, d.owner.token));
    expect((await p.get(`/v1/deals/${d.dealId}`, d.agent.token)).code).toBe('NOT_A_PARTY');
    expect((await p.get(`/v1/deals/${d.dealId}/messages`, d.agent.token)).code).toBe('NOT_A_PARTY');
    expect((await say(d.dealId, 'Hi', d.agent.token)).code).toBe('NOT_A_PARTY');
    expect((await p.get('/v1/me/deals', d.agent.token)).body.data).toEqual([]);
    expect(await h.ctx.ports.mandates.forDeal(d.dealId)).toBeNull();
    expect((await t.deal(d.dealId)).agentId).toBeNull();
    await t.ok(say(d.dealId, 'Still here', d.renter.token));
    const last = (await t.events('deal.message.created', d.dealId)).at(-1)!;
    expect(last.audience).not.toContain(d.agent.id);
    expect(last.audience).toEqual(expect.arrayContaining([d.owner.id, d.renter.id]));
  });
});

describe('when the home changes', () => {
  it('[T30] archiving it closes deals that aren’t approved yet, through the event', async () => {
    const [d, kept] = [await t.direct(), await t.direct()];
    await setDeal(kept.dealId, { status: 'AWAITING_PAYMENT' });
    await setHome(kept.id, { status: 'archived' });
    await t.room().deals.followListing(kept.id);
    expect((await t.deal(kept.dealId)).status).toBe('AWAITING_PAYMENT');
    await t.ok(p.send('DELETE', `/v1/listings/${d.id}`, { token: d.owner.token }));
    await t.settled();
    await expect.poll(async () => (await t.deal(d.dealId)).status).toBe('CLOSED_BEFORE_PAYMENT');
  });

  it('[T3][E21] a scam report stops steps forward but not leaving or talking, until it clears', async () => {
    const d = await t.direct();
    const proceed = () => p.post(`/v1/deals/${d.dealId}/proceed`, {}, d.renter.token);
    expect(await proceed()).toMatchObject({ code: 'VALIDATION_FAILED', body: { error: { details: { fields: { inspection: expect.any(String) } } } } }); // not seen yet
    await setHome(d.id, { status: 'paused', pauseReason: 'report' });
    // Refused before the event has marked the deal, too.
    expect(await proceed()).toMatchObject({ code: 'STATE_CHANGED', body: { error: { details: { held_for_report: true } } } });
    await t.room().deals.followListing(d.id);
    expect((await t.deal(d.dealId)).heldForReportAt).not.toBeNull();
    expect(await t.view(d.dealId, d.renter.token)).toMatchObject({ paused_for_checks: true, next_action: null });
    expect((await say(d.dealId, 'What is happening?', d.renter.token)).status).toBe(201);
    await setHome(d.id, { status: 'live', pauseReason: null });
    await t.room().deals.followListing(d.id);
    expect((await t.deal(d.dealId)).heldForReportAt).toBeNull();
  });
});

it('[FR-9.1] a lead opened by the appointed agent starts as a normal deal', async () => {
  const [home, renter, other] = [await t.managed(), await t.user('renter'), await t.verified()];
  const open = (id: string) => h.ctx.db.tx((tx) => h.ctx.ports.deals.openFromLead({ agent: { type: 'user', id, role: 'agent', sessionId: id }, renterId: renter.id, listingId: home.id, message: 'This one fits what you asked for' }, tx));
  await expect(open(other.id)).rejects.toThrow();
  const id = await open(home.agent.id);
  expect(await t.deal(id)).toMatchObject({ status: 'INQUIRY', renterId: renter.id, agentId: home.agent.id });
});

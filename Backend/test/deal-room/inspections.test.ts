import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { Uuid } from '../../src/contracts/index.js';
import { schema } from '../../src/platform/db/index.js';
import { DAYS } from '../clock.js';
import { WEDNESDAY, useRooms } from '../helpers/rooms.js';

const t = useRooms();
const { p, h } = t;
const THURSDAY = '2026-12-17T10:00:00.000Z';
const direct = async (set = {}) => { const d = await t.direct(set); await t.hours(d.owner.id); return d; };
const withAgent = async () => { const d = await t.withAgent(); await t.hours(d.agent.id); return d; };
const ask = (dealId: Uuid, starts_at: string, token: string) => p.post(`/v1/deals/${dealId}/inspections`, { starts_at }, token);
const row = async (id: Uuid) => (await t.db().select().from(schema.inspections).where(eq(schema.inspections.id, id)))[0]!;
const at = async (time: string, work: () => Promise<void>) => { const before = h.clock.now(); h.clock.set(time); try { await work(); } finally { h.clock.set(before); } };

describe('booking', () => {
  it('[E18][R22][FR-10.1][ERR SLOT_UNAVAILABLE] offers the agent’s free times and refuses any other with the next ones', async () => {
    const d = await withAgent();
    const slots = (await p.get(`/v1/homes/${d.id}/inspection-slots?from=2026-12-16&to=2026-12-16`, d.renter.token)).body.data as { at: string }[];
    expect(slots[0]!.at).toBe('2026-12-16T08:00:00.000Z');
    for (const bad of ['2026-12-16T20:00:00.000Z', '2026-12-16T10:05:00.000Z', '2026-12-20T10:00:00.000Z', '2026-12-14T10:00:00.000Z']) {
      const r = await ask(d.dealId, bad, d.renter.token);
      expect([r.status, r.code, (r.body.error.details.next_slots as string[]).length]).toEqual([422, 'SLOT_UNAVAILABLE', 5]);
    }
    const id = await t.visit(d);
    expect(await row(id)).toMatchObject({ approverId: d.agent.id, status: 'requested', replyBy: new Date('2026-12-15T17:00:00Z') });
    expect((await ask(d.dealId, THURSDAY, d.renter.token)).code).toBe('STATE_CHANGED');
    // With an agent, the landlord doesn't answer.
    expect((await t.act(id, 'confirm', d.owner.token)).code).toBe('ROLE_NOT_ALLOWED');
    expect((await t.act(id, 'confirm', d.agent.token)).status).toBe(200);
  });

  it('[FR-10.2][R22] two renters taking one slot: one gets it, and the gap is kept across homes', async () => {
    const owner = await t.landlord();
    await t.hours(owner.id);
    const deals = await Promise.all([1, 2].map(async () => t.asked({ id: await t.live(owner.id) })));
    const sent = await Promise.all(deals.map((d) => ask(d.dealId, WEDNESDAY, d.renter.token)));
    expect(sent.map((r) => r.status).sort()).toEqual([201, 422]);
    const loser = deals[sent.findIndex((r) => r.status === 422)]!;
    expect((await ask(loser.dealId, '2026-12-16T10:45:00.000Z', loser.renter.token)).code).toBe('SLOT_UNAVAILABLE');
    expect((await ask(loser.dealId, '2026-12-16T11:00:00.000Z', loser.renter.token)).status).toBe(201);
  });

  it('[FR-10.2] a visit request can open the deal, and during early access only for a pass holder', async () => {
    const owner = await t.landlord();
    await t.hours(owner.id);
    const id = await t.live(owner.id, { earlyAccessUntil: new Date(h.clock.now().getTime() + 1 * DAYS) });
    const [holder, plain] = [await t.user('renter'), await t.user('renter')];
    t.shop.give(holder.id, 'early_access');
    const open = (token: string, starts_at = WEDNESDAY) => p.post(`/v1/homes/${id}/deals`, { kind: 'inspection', starts_at }, token);
    expect((await open(plain.token)).status).toBeGreaterThanOrEqual(400);
    expect((await open(holder.token, '2026-12-16T03:00:00.000Z')).code).toBe('SLOT_UNAVAILABLE');
    expect((await p.get('/v1/me/deals', holder.token)).body.data).toEqual([]);
    expect((await open(holder.token)).status).toBe(201);
    await t.db().update(schema.listings).set({ earlyAccessUntil: null }).where(eq(schema.listings.id, id));
    expect((await open(plain.token, '2026-12-16T09:00:00.000Z')).status).toBe(201);
    const agenda = (await p.get('/v1/me/agenda?date=2026-12-16', owner.token)).body;
    expect(agenda.visits).toEqual([]);
    expect((agenda.requests as { priority: boolean }[]).map((r) => r.priority)).toEqual([true, false]);
  });
});

describe('answering', () => {
  it('[FR-10.3] declines, and suggests up to three rounds that the renter can take', async () => {
    const d = await direct();
    const id = await t.visit(d);
    const suggest = (slots: string[]) => t.act(id, 'suggest', d.owner.token, { starts_at: slots });
    expect((await suggest([THURSDAY, '2026-12-17T03:00:00.000Z'])).code).toBe('SLOT_UNAVAILABLE');
    for (let i = 0; i < 3; i++) expect((await suggest([THURSDAY, '2026-12-17T12:00:00.000Z'])).body.status).toBe('suggested');
    expect((await suggest([THURSDAY])).code).toBe('STATE_CHANGED');
    expect(await t.view(d.dealId, d.renter.token)).toMatchObject({ next_action: 'reply' });
    expect((await t.act(id, 'accept-suggestion', d.renter.token, { starts_at: WEDNESDAY })).code).toBe('VALIDATION_FAILED');
    expect((await t.act(id, 'accept-suggestion', d.renter.token, { starts_at: THURSDAY })).body).toMatchObject({ status: 'confirmed', starts: { at: THURSDAY } });
    const other = await direct();
    const visit = await t.visit(other);
    await t.ok(t.act(visit, 'decline', other.owner.token, { reason: 'Away. Ring 08031234541' }));
    expect((await row(visit)).declineReason).toBe('Away. Ring 08•• ••• ••41');
  });

  it('[FR-10.3][ERR OFFER_EXPIRED] an unanswered request lapses at reply-by, before the job as well as after', async () => {
    const d = await direct();
    const id = await t.visit(d);
    await at('2026-12-15T17:00:00Z', async () => {
      const owner = h.sessions.user(d.owner.id, 'landlord');
      expect((await t.act(id, 'confirm', owner)).code).toBe('OFFER_EXPIRED');
      await t.room().inspections.lapseDue();
      expect((await row(id)).status).toBe('lapsed');
      expect((await t.act(id, 'confirm', owner)).code).toBe('OFFER_EXPIRED');
      expect(await t.events('inspection.lapsed', d.dealId)).toHaveLength(1);
      expect((await ask(d.dealId, THURSDAY, h.sessions.user(d.renter.id, 'renter'))).status).toBe(201);
    });
  });

  it('[FR-10.6] reminds once the day before and once two hours before', async () => {
    const d = await direct();
    await t.ok(t.act(await t.visit(d), 'confirm', d.owner.token));
    const sent = async () => (await t.events('inspection.reminder', d.dealId)).map((e) => e.payload['when'] as string);
    for (const time of ['2026-12-15T09:55:00Z', '2026-12-15T10:00:00Z', '2026-12-15T10:05:00Z', '2026-12-16T08:00:00Z', '2026-12-16T08:05:00Z']) await at(time, () => t.room().inspections.remind());
    expect(await sent()).toEqual(['day_before', 'two_hours']);
  });
});

describe('afterwards', () => {
  it('[T3][FR-10.5][FR-9.5] counts as seen an hour after the end, and then the renter can go ahead', async () => {
    const d = await direct();
    const id = await t.visit(d);
    await t.ok(t.act(id, 'confirm', d.owner.token));
    const proceed = (token: string) => p.post(`/v1/deals/${d.dealId}/proceed`, {}, token);
    await at('2026-12-16T11:29:00Z', async () => {
      await t.room().inspections.completeDue();
      expect((await proceed(h.sessions.user(d.renter.id, 'renter'))).code).toBe('VALIDATION_FAILED');
    });
    await at('2026-12-16T11:30:00Z', async () => {
      const renter = h.sessions.user(d.renter.id, 'renter');
      expect(await t.view(d.dealId, renter)).toMatchObject({ next_action: 'make_offer', inspections: [{ status: 'completed' }] });
      expect((await t.act(id, 'no-show', renter)).code).toBe('STATE_CHANGED');
      expect((await proceed(renter)).body.status).toBe('NEGOTIATING'); // the job hasn't run
      await t.room().inspections.completeDue();
      expect((await row(id)).status).toBe('completed');
    });
  });

  it('[FR-10.5] either side can say the other didn’t come, once it has started', async () => {
    const d = await direct();
    const id = await t.visit(d);
    await t.ok(t.act(id, 'confirm', d.owner.token));
    expect((await t.act(id, 'no-show', d.renter.token)).code).toBe('STATE_CHANGED');
    await at('2026-12-16T10:20:00Z', async () => {
      expect((await t.act(id, 'cancel', h.sessions.user(d.renter.id, 'renter'))).code).toBe('STATE_CHANGED');
      expect((await t.act(id, 'no-show', h.sessions.user(d.renter.id, 'renter'))).body.status).toBe('no_show');
    });
    expect((await row(id)).noShowBy).toBe('host');
    expect(await h.ctx.ports.inspections.hasCompletedOnDeal(d.dealId)).toBe(false);
  });

  it('[E7][FR-8.7] an agent who hosted a visit keeps that deal after the mandate ends; one who only booked it doesn’t', async () => {
    const d = await withAgent();
    await t.ok(t.act(await t.visit(d), 'confirm', d.agent.token));
    const later = await t.asked(d);
    const pending = await t.visit(later, '2026-12-18T10:00:00.000Z');
    await at('2026-12-17T09:00:00Z', async () => {
      const [owner, agent] = [h.sessions.user(d.owner.id, 'landlord'), h.sessions.user(d.agent.id, 'agent')];
      await t.ok(p.post(`/v1/mandates/${d.mandateId}/end`, {}, owner));
      expect((await p.get(`/v1/deals/${d.dealId}`, agent)).status).toBe(200);
      expect((await h.ctx.ports.mandates.forDeal(d.dealId))?.agentId).toBe(d.agent.id);
      expect((await t.deal(d.dealId)).agentId).toBe(d.agent.id);
      expect((await p.get(`/v1/deals/${later.dealId}`, agent)).code).toBe('NOT_A_PARTY');
      expect(await h.ctx.ports.mandates.forDeal(later.dealId)).toBeNull();
      expect((await p.get('/v1/me/deals', agent)).body.data).toHaveLength(1);
      // The landlord answers the visit the agent left behind.
      expect(await row(pending)).toMatchObject({ approverId: d.owner.id, status: 'requested' });
      expect((await t.act(pending, 'confirm', owner)).status).toBe(200);
    });
    await at('2027-06-01T09:00:00Z', async () => { expect((await h.ctx.ports.mandates.forDeal(d.dealId))?.agentId).toBe(d.agent.id); });
  });

  it('[T4][FR-10.4] passing cancels the visit and tells the host', async () => {
    const d = await direct();
    const id = await t.visit(d);
    await t.ok(t.act(id, 'confirm', d.owner.token));
    await t.ok(p.post(`/v1/deals/${d.dealId}/pass`, {}, d.renter.token));
    expect((await row(id)).status).toBe('cancelled');
    expect((await t.events('inspection.cancelled', d.dealId))[0]!.audience).toContain(d.owner.id);
    expect(await h.ctx.ports.inspections.hasConfirmed(d.renter.id, d.id)).toBe(false);
  });
});

describe('the exact place', () => {
  const SECRET = /Admiralty|6\.4478|3\.4723/;
  it('[AT Address reveal][R10][FR-10.4] appears for this renter only once confirmed, and goes again when moved or cancelled, everywhere', async () => {
    const d = await withAgent();
    const stranger = await t.asked(d);
    const id = await t.visit(d);
    /** Every channel this module and the listing page have. */
    const channels = async (token: string) => {
      const ics = await h.app.inject({ method: 'GET', url: `/v1/inspections/${id}/calendar.ics`, headers: { authorization: `Bearer ${token}` } });
      return { listing: JSON.stringify((await p.get(`/v1/homes/${d.id}`, token)).body), deal: JSON.stringify(await t.view(d.dealId, token)), calendar: ics.body };
    };
    const never = async () => {
      const others = [(await p.get(`/v1/homes/${d.id}`, stranger.renter.token)).body, await t.view(stranger.dealId, stranger.renter.token), (await p.get(`/v1/deals/${d.dealId}/messages`, d.renter.token)).body, (await p.get('/v1/me/deals', d.renter.token)).body];
      const stored = [(await t.db().select().from(schema.domainEvents).where(eq(schema.domainEvents.aggregateId, d.dealId))).map((e) => e.payload), (await t.db().select().from(schema.idempotencyKeys).where(eq(schema.idempotencyKeys.actorId, d.renter.id))).map((k) => k.response)];
      expect(JSON.stringify([others, stored])).not.toMatch(SECRET);
    };
    const hidden = async () => { for (const [name, text] of Object.entries(await channels(d.renter.token))) expect(text, name).not.toMatch(SECRET); expect((await h.ctx.ports.inspections.forViewer(id, d.renter.id))?.addressLine).toBeNull(); await never(); };
    const shown = async () => { for (const [name, text] of Object.entries(await channels(d.renter.token))) expect(text, name).toMatch(/Admiralty/); expect((await h.ctx.ports.inspections.forViewer(id, d.renter.id))?.addressLine).toBe('14 Admiralty Way'); await never(); };

    await hidden();
    await t.ok(t.act(id, 'confirm', d.agent.token));
    await shown();
    expect((await p.get('/v1/me/agenda?date=2026-12-16', d.agent.token)).body.visits).toMatchObject([{ id, address_line: '14 Admiralty Way', i_am_host: true }]);
    await t.ok(t.act(id, 'reschedule', d.renter.token, { starts_at: THURSDAY }));
    await hidden();
    await t.ok(t.act(id, 'confirm', d.agent.token));
    await shown();
    await t.ok(t.act(id, 'cancel', d.renter.token));
    await hidden();
    expect((await channels(d.renter.token)).calendar).toMatch(/STATUS:CANCELLED/);
    expect(await h.ctx.ports.inspections.forViewer(id, stranger.renter.id)).toBeNull();
    // An agent whose mandate ends loses the address, the file and the agenda with it.
    await t.ok(p.post(`/v1/mandates/${d.mandateId}/end`, {}, d.owner.token));
    expect((await p.get(`/v1/inspections/${id}/calendar.ics`, d.agent.token)).code).toBe('NOT_A_PARTY');
    expect((await p.get('/v1/me/agenda?date=2026-12-17', d.agent.token)).body).toMatchObject({ visits: [], requests: [] });
  });

  it('[FR-10.7][R10] makes a calendar file with safe text and lines short enough', async () => {
    const d = await direct({ title: 'Flat, with a "view"; and a very long title that goes on past the end of one calendar line', addressLine: '1, Ọ́yọ́ Close' });
    const id = await t.visit(d);
    await t.ok(t.act(id, 'confirm', d.owner.token));
    const r = await h.app.inject({ method: 'GET', url: `/v1/inspections/${id}/calendar.ics`, headers: { authorization: `Bearer ${d.renter.token}` } });
    expect(r.headers).toMatchObject({ 'content-type': 'text/calendar; charset=utf-8', 'cache-control': 'no-store' });
    expect(r.body.split('\r\n').every((l) => Buffer.byteLength(l) <= 75)).toBe(true);
    const whole = r.body.replaceAll('\r\n ', '');
    expect(whole).toContain('LOCATION:1\\, Ọ́yọ́ Close\\, Lekki Phase 1');
    expect(whole).toContain('DTSTART:20261216T100000Z');
    expect(whole).toContain('Flat\\, with a "view"\\; and');
  });
});

import { beforeAll, expect, it } from 'vitest';
import type { Uuid } from '../../src/contracts/index.js';
import { DEMO, seedDemo } from '../../src/platform/db/seed.js';
import { until } from '../helpers/harness.js';
import { PITCH, WEDNESDAY, offerBody, useRooms } from '../helpers/rooms.js';

const t = useRooms();
const { p, h } = t;
beforeAll(async () => { await seedDemo({ db: h.ctx.db, crypto: h.ctx.crypto, clock: h.clock }); await t.hours(DEMO.tunde); });
/** The seed people. */
const chidi = () => ({ id: DEMO.chidi as Uuid, token: h.sessions.user(DEMO.chidi, 'renter') });
const femi = () => ({ id: DEMO.femi as Uuid, token: h.sessions.user(DEMO.femi, 'landlord') });
const tunde = () => ({ id: DEMO.tunde as Uuid, token: h.sessions.user(DEMO.tunde, 'agent') });

/** Everything the server streams to one person. */
const listen = async (path: string, token: string) => {
  const c = new AbortController();
  const res = await fetch(h.baseUrl + path, { headers: { authorization: `Bearer ${token}` }, signal: c.signal });
  const s = { raw: '', stop: () => c.abort() };
  void (async () => { const d = new TextDecoder(); for await (const chunk of res.body!) s.raw += d.decode(chunk, { stream: true }); })().catch(() => undefined);
  return s;
};

it('[W3][W1][FR-8.1][FR-9.1][FR-10.1][T1][T3][T5][R12][R22][AT Address reveal] Tunde becomes the agent, and Chidi asks, visits, offers and accepts ₦2,400,000', async () => {
  // Femi's flat needs an agent. Tunde applies, is offered the mandate and takes it.
  const application = (await t.ok(p.post(`/v1/listings/${DEMO.flat}/applications`, { pitch: PITCH }, tunde().token))).id as Uuid;
  await t.ok(p.post(`/v1/applications/${application}/shortlist`, {}, femi().token));
  await t.ok(p.post(`/v1/applications/${application}/appoint`, { edit_scope: ['photos'] }, femi().token));
  await t.ok(p.post(`/v1/applications/${application}/accept`, {}, tunde().token));

  // Chidi asks, books and sees it.
  const { dealId } = await t.asked({ id: DEMO.flat }, chidi());
  const [renterStream, agentStream] = [await listen(`/v1/deals/${dealId}/stream`, chidi().token), await listen(`/v1/deals/${dealId}/stream`, tunde().token)];
  const visit = await t.visit({ dealId, renter: chidi() });
  expect((await t.view(dealId, chidi().token)).location).toMatchObject({ exact: false, address_line: null });
  await t.ok(t.act(visit, 'confirm', tunde().token));
  expect((await t.view(dealId, chidi().token)).location).toMatchObject({ exact: true, address_line: '1 Example Close, Lekki Phase 1' });
  expect((await p.get('/v1/me/free-times?near=2026-12-16T10:00:00.000Z', tunde().token)).body.data.map((x: { at: string }) => x.at)).not.toContain(WEDNESDAY); // eslint-disable-line @typescript-eslint/no-unsafe-call
  h.clock.set('2026-12-16T11:30:00Z');
  await t.room().inspections.completeDue();
  expect((await t.ok(p.post(`/v1/deals/${dealId}/proceed`, {}, chidi().token))).status).toBe('NEGOTIATING');

  // They agree on the listed rent.
  await t.ok(p.post(`/v1/deals/${dealId}/bids`, offerBody(2_200_000), chidi().token));
  const counter = (await t.ok(p.post(`/v1/deals/${dealId}/bids`, offerBody(2_400_000), tunde().token))).bid;
  expect(counter).toMatchObject({ number: 2, annual_rent: { display: '₦2,400,000' } });
  expect(await t.view(dealId, chidi().token)).toMatchObject({ next_action: 'review_offer' });
  expect((await t.ok(p.post(`/v1/deals/${dealId}/bids/${counter.id}/accept`, {}, chidi().token))).deal.status).toBe('TERMS_PENDING_LANDLORD');
  expect(await h.ctx.ports.deals.acceptedBid(dealId)).toMatchObject({ annualRent: 240_000_000 });
  expect(await t.view(dealId, femi().token)).toMatchObject({ stage: 'review_and_pay', next_action: 'approve_terms' });

  // R10: the stream said what happened, never where, to whom to ring, or how low Femi would go.
  await until(() => renterStream.raw.includes('bid.accepted') && agentStream.raw.includes('bid.accepted'));
  expect(renterStream.raw).toContain('inspection.confirmed');
  for (const s of [renterStream, agentStream]) { expect(s.raw).not.toMatch(/Example Close|0800000|minimum|2400000/); s.stop(); }
});

it('[W2][FR-8.4][FR-9.1][T2][T5] Femi lets a home without an agent and accepts an offer', async () => {
  h.clock.set('2026-12-14T09:00:00Z');
  const id = await t.live(DEMO.femi, { showingMode: 'agent', status: 'in_review', publishedAt: null });
  expect((await t.ok(p.post(`/v1/listings/${id}/let-myself`, {}, femi().token))).live).toBe(true);
  const open = () => p.post(`/v1/homes/${id}/deals`, { kind: 'offer', ...offerBody(2_250_000) }, chidi().token);
  expect((await open()).code).toBe('NOT_FOUND'); // new homes are for pass holders at first
  h.clock.set('2026-12-16T09:00:00Z');
  const deal = await t.ok(open());
  const page = await t.view(deal.id as Uuid, femi().token);
  expect(page).toMatchObject({ next_action: 'review_offer', active_bid: { mine: false } });
  await t.ok(p.post(`/v1/deals/${deal.id}/bids/${page['active_bid'].id}/accept`, {}, femi().token));
  expect(await t.deal(deal.id as Uuid)).toMatchObject({ status: 'TERMS_PENDING_LANDLORD', agentId: null, mandateId: null });
});

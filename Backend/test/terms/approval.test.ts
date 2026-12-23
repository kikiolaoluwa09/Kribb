import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { schema } from '../../src/platform/db/index.js';
import { bps } from '../../src/platform/money/index.js';
import { HOURS } from '../clock.js';
import { offerBody } from '../helpers/rooms.js';
import { useTerms } from '../helpers/terms.js';

const t = useTerms();
const { h, p } = t;
const eventsOn = async (type: string, dealId: string) => (await t.events(type, dealId)).map((e) => e.payload);

describe('building the first terms', () => {
  it('[R6][R7][R8][FR-9.9][T5] accepting an offer freezes the worked deal as version 1', async () => {
    const d = await t.pendingWithAgent();
    expect(await t.deal(d.dealId)).toMatchObject({ status: 'TERMS_PENDING_LANDLORD', currentTermsVersion: 1, agreedTermsVersion: null, moveInOn: '2027-01-15' });
    expect(await t.version(d.dealId, 1)).toMatchObject({ status: 'pending_landlord', proposedBy: 'system', renterTotal: 278_800_000, landlordNet: 246_400_000, tenancyStart: '2027-01-15', tenancyEnd: '2028-01-14', agreementDocKey: `agreement/${d.dealId}/v1.pdf` });
    expect(await h.ctx.ports.terms.get(d.dealId, 1)).toMatchObject({ agentNet: 24_000_000, kribbTotal: 8_400_000 });
    expect(await eventsOn('terms.version_created', d.dealId)).toEqual([{ deal_id: d.dealId, version: 1, proposed_by: 'system', renter_total: 278_800_000 }]);
    expect(await t.audits(d.dealId)).toEqual(expect.arrayContaining(['terms.created', 'terms.agreement_ready']));
  });
  it('[R6][FR-9.9] a cap below the mandate’s rate stops the terms and the acceptance with them', async () => {
    const d = await t.withAgent();
    const { bid } = await t.ok(p.post(`/v1/deals/${d.dealId}/bids`, offerBody(2_400_000), d.renter.token));
    const at = h.clock.now();
    await t.configure('fees.commission_cap_bps', 500);
    const r = await p.post(`/v1/deals/${d.dealId}/bids/${bid.id}/accept`, {}, d.owner.token);
    await t.db().delete(schema.configValues).where(and(eq(schema.configValues.key, 'fees.commission_cap_bps'), eq(schema.configValues.effectiveFrom, at)));
    await h.ctx.config.refresh();
    expect(r).toMatchObject({ status: 500, code: 'INTERNAL' });
    expect(JSON.stringify(r.body)).not.toContain('bps');
    expect(await t.versions(d.dealId)).toEqual([]);
    expect(await t.deal(d.dealId)).toMatchObject({ status: 'NEGOTIATING', currentTermsVersion: null });
    expect(await h.ctx.telemetry.registry.metrics()).toContain('kribb_terms_events_total{event="refused_commission_cap"} 1');
  });
  it('[T6] the landlord is asked once, when there is an agreement to approve', async () => {
    const d = await t.pending();
    await t.settled();
    await t.ready(d.dealId, 1);
    expect(await eventsOn('terms.pending_approval', d.dealId)).toEqual([{ deal_id: d.dealId, version: 1 }]);
    expect((await t.events('terms.pending_approval', d.dealId))[0]!.audience).toEqual([d.owner.id]);
  });
  it('an agreement whose job was lost is made by the next sweep', async () => {
    const d = await t.pending();
    // Version 2 arrives without its event.
    await t.db().insert(schema.termsVersions).values({ ...(await t.version(d.dealId, 1)), version: 2, status: 'superseded', agreementDocKey: null });
    await t.terms().agreements.prepareWaiting();
    expect((await t.version(d.dealId, 2)).agreementDocKey).toBeNull(); // too new: its job may still be running
    h.clock.advance(3 * 60_000);
    await t.terms().agreements.prepareWaiting();
    expect((await t.version(d.dealId, 2)).agreementDocKey).toBe(`agreement/${d.dealId}/v2.pdf`);
  });
});

describe('the landlord approves', () => {
  it('[T6][FR-9.6][FR-11.2][R12][R18] approving holds the home and gives the renter 36 hours', async () => {
    const d = await t.pendingWithAgent();
    h.world.payoutAccountActive = true;
    const r = await t.ok(t.answer(d.dealId, 1, 'approve', d.owner.token));
    const payBy = new Date(h.clock.now().getTime() + 36 * HOURS).toISOString();
    expect(r).toMatchObject({ version: 1, status: 'approved', deal: { status: 'AWAITING_PAYMENT', current_terms_version: 1, agreed_terms_version: null, pay_by: { at: payBy } } });
    expect(await t.row(d.id)).toMatchObject({ status: 'on_hold', heldByDealId: d.dealId, holdUntil: new Date(payBy) });
    expect((await t.version(d.dealId, 1)).landlordApprovedAt).toEqual(h.clock.now());
    expect(await eventsOn('payment.due', d.dealId)).toEqual([{ deal_id: d.dealId, version: 1, pay_by: payBy }]);
    expect(await t.audits(d.dealId)).toEqual(expect.arrayContaining(['terms.approved', 'deal.landlord_approved']));
    expect(await h.ctx.ports.terms.agreed(d.dealId)).toBeNull(); // approved isn't agreed: nothing can be paid yet
  });
  it('[AT Only landlord accepts][R12][FR-9.6][ERR ONLY_LANDLORD_ACCEPTS] an agent can’t approve, reject or change the terms', async () => {
    const d = await t.pendingWithAgent();
    h.world.payoutAccountActive = true;
    for (const what of ['approve', 'reject'] as const) expect(await t.answer(d.dealId, 1, what, d.agent.token)).toMatchObject({ status: 403, code: 'ONLY_LANDLORD_ACCEPTS' });
    expect(await p.send('PUT', `/v1/deals/${d.dealId}/terms`, { token: d.agent.token, body: { annual_rent: 250_000_000 }, headers: { 'if-match': '1' } })).toMatchObject({ status: 403, code: 'ONLY_LANDLORD_ACCEPTS' });
    expect(await t.versions(d.dealId)).toEqual(['1 pending_landlord']);
    expect(await t.audits(d.dealId)).toContain('denied:terms.accept');
  });
  it('[ERR PAYOUT_ACCOUNT_REQUIRED][T6] needs somewhere to pay the landlord, and says so early (G-27)', async () => {
    const d = await t.pending();
    h.world.payoutAccountActive = false;
    expect(await t.page(d.dealId, 1, d.owner.token)).toMatchObject({ payout_account_ready: false });
    expect(await t.answer(d.dealId, 1, 'approve', d.owner.token)).toMatchObject({ status: 422, code: 'PAYOUT_ACCOUNT_REQUIRED' });
    expect((await t.row(d.id)).status).toBe('live');
    expect(await t.deal(d.dealId)).toMatchObject({ status: 'TERMS_PENDING_LANDLORD', payBy: null });
  });
  it('[FR-9.10] can’t approve before the agreement exists', async () => {
    const d = await t.pending();
    const deal = (await h.ctx.ports.deals.get(d.dealId))!;
    h.world.payoutAccountActive = true;
    // A row the job hasn't reached yet: the event is in the same transaction, so it can't have run.
    await h.ctx.db.tx(async (tx) => {
      const { terms } = t.terms();
      await terms.port.buildForDeal(deal.id, 'system', tx);
      await expect(terms.approve(tx, { type: 'user', id: d.owner.id, role: 'landlord', sessionId: d.owner.id }, d.dealId, 2)).rejects.toMatchObject({ code: 'STATE_CHANGED', details: { agreement: 'being_prepared' } });
    });
  });
  it('[ERR TERMS_CHANGED][ERR VERSION_CONFLICT] refuses an old version, a missing one and a stale If-Match', async () => {
    const d = await t.pending();
    h.world.payoutAccountActive = true;
    await h.ctx.db.tx((tx) => h.ctx.ports.terms.buildForDeal(d.dealId, 'system', tx));
    expect(await t.answer(d.dealId, 1, 'approve', d.owner.token)).toMatchObject({ code: 'TERMS_CHANGED', body: { error: { details: { current_version: 2 } } } });
    expect((await t.answer(d.dealId, 9, 'approve', d.owner.token)).code).toBe('NOT_FOUND');
    await t.ready(d.dealId, 2);
    expect((await t.answer(d.dealId, 2, 'approve', d.owner.token, { headers: { 'if-match': '1' } })).code).toBe('VERSION_CONFLICT');
    await t.ok(t.answer(d.dealId, 2, 'approve', d.owner.token));
    expect((await t.answer(d.dealId, 2, 'approve', d.owner.token)).code).toBe('STATE_CHANGED'); // nothing left to approve
  });
  it('[E21] nothing goes forward while the home is reported', async () => {
    const d = await t.pending();
    h.world.payoutAccountActive = true;
    await t.db().update(schema.listings).set({ pauseReason: 'report' }).where(eq(schema.listings.id, d.id));
    expect(await t.answer(d.dealId, 1, 'approve', d.owner.token)).toMatchObject({ code: 'STATE_CHANGED', body: { error: { details: { held_for_report: true } } } });
    expect((await t.change(d, { annual_rent: 250_000_000 })).code).toBe('STATE_CHANGED');
    await t.ok(t.answer(d.dealId, 1, 'reject', d.owner.token)); // stepping back still works
  });
  it('[E13][R18][ERR LISTING_HELD] two deals approved at the same moment: one home, one renter', async () => {
    h.world.payoutAccountActive = true;
    for (let i = 0; i < 4; i++) {
      const first = await t.pending();
      const second = await t.priced({ ...first, ...(await t.asked(first)) });
      const answers = await Promise.all([first, second].map((d) => t.answer(d.dealId, 1, 'approve', d.owner.token)));
      expect(answers.map((a) => a.code ?? 'ok').sort()).toEqual(['LISTING_HELD', 'ok']);
      const winner = answers[0]!.status === 200 ? first : second;
      expect((await t.row(first.id)).heldByDealId).toBe(winner.dealId);
      expect([await t.versions(first.dealId), await t.versions(second.dealId)].flat().sort()).toEqual(['1 approved', '1 pending_landlord']);
    }
  });
});

describe('the landlord sends the terms back', () => {
  it('[T7] rejecting the first terms reopens the talks, and the next price makes version 2', async () => {
    const d = await t.pending();
    expect(await t.ok(t.answer(d.dealId, 1, 'reject', d.owner.token))).toMatchObject({ status: 'declined', deal: { status: 'NEGOTIATING' } });
    await t.ok(p.post(`/v1/deals/${d.dealId}/bids`, offerBody(2_500_000), d.owner.token));
    const { active_bid: counter } = await t.view(d.dealId, d.renter.token);
    await t.ok(p.post(`/v1/deals/${d.dealId}/bids/${counter.id}/accept`, {}, d.renter.token));
    expect(await t.versions(d.dealId)).toEqual(['1 declined', '2 pending_landlord']);
    expect(await t.version(d.dealId, 2)).toMatchObject({ renterTotal: 260_000_000 });
  });
  it('[T7] changing them before approval does too, and a deposit set that way is kept', async () => {
    const d = await t.pending();
    expect(await t.ok(t.change(d, { caution_deposit: 0, move_in_on: '2027-02-01' }))).toMatchObject({ version: 2, status: 'pending_landlord', deal: { status: 'NEGOTIATING', current_terms_version: 2 } });
    expect(await t.versions(d.dealId)).toEqual(['1 superseded', '2 pending_landlord']);
    await t.ready(d.dealId, 2);
    expect(await eventsOn('terms.pending_approval', d.dealId)).toHaveLength(1); // the landlord wrote version 2: nobody asks them about it
    expect((await t.answer(d.dealId, 2, 'approve', d.owner.token)).code).toBe('STATE_CHANGED');
    const { bid } = await t.ok(p.post(`/v1/deals/${d.dealId}/bids`, offerBody(2_400_000, { move_in_on: '2027-02-01' }), d.renter.token));
    await t.ok(p.post(`/v1/deals/${d.dealId}/bids/${bid.id}/accept`, {}, d.owner.token));
    expect(await t.versions(d.dealId)).toEqual(['1 superseded', '2 superseded', '3 pending_landlord']);
    expect(await t.version(d.dealId, 3)).toMatchObject({ renterTotal: 240_000_000, tenancyStart: '2027-02-01' });
  });
});

describe('what the price rests on', () => {
  it('[R6][FR-9.9] a direct deal is charged by the landlord’s plan when each version is made (G-35)', async () => {
    const d = await t.direct();
    h.world.payoutAccountActive = true;
    t.shop.plans.set(d.owner.id, { plan: 'landlord_plus', bps: bps(300) });
    await t.approved(t.priced(d));
    t.shop.plans.set(d.owner.id, { plan: 'landlord_pro', bps: bps(200) });
    await t.ok(t.change(d, { move_in_on: '2027-02-01' }));
    expect(await h.ctx.ports.terms.get(d.dealId, 1)).toMatchObject({ renterTotal: 250_000_000, landlordNet: 242_800_000, kribbTotal: 7_200_000, configSnapshot: { landlord_plan: 'landlord_plus' } });
    expect(await h.ctx.ports.terms.get(d.dealId, 2)).toMatchObject({ renterTotal: 250_000_000, landlordNet: 245_200_000, kribbTotal: 4_800_000, configSnapshot: { landlord_plan: 'landlord_pro' } });
  });
});

import { and, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Actor, DealStatus, Role } from '../../src/contracts/index.js';
import { schema } from '../../src/platform/db/index.js';
import { newId } from '../../src/platform/ids.js';
import { useHarness } from '../helpers/harness.js';
import { WORKED_DEAL } from '../fixtures/worked-deal.js';
import type { TransitionInput } from '../../src/domain/deal/transition-deal.js';

const h = useHarness();
const user = (id: string, role: Role): Actor => ({ type: 'user', id, role, sessionId: newId() });
const go = (input: TransitionInput) => h.ctx.db.tx((tx) => h.ctx.transitionDeal(tx, input));
const row = async (id: string) => (await h.ctx.db.primary.select().from(schema.deals).where(eq(schema.deals.id, id)))[0]!;
const outbox = (id: string) => h.ctx.db.primary.select().from(schema.domainEvents).where(eq(schema.domainEvents.dealId, id));

beforeEach(() => { h.world.payoutAccountActive = true; h.world.mandate = null; });
const listed = async () => {
  const ownerId = await h.make.user('landlord');
  const id = await h.make.listing(ownerId);
  h.world.listing = { id, ownerId, status: 'live', showingMode: 'agent', annualRent: WORKED_DEAL.annualRent, cautionDeposit: WORKED_DEAL.cautionDeposit, openToOffers: true, earlyAccessUntil: null, currentVersion: 1, title: 'Flat', areaName: 'Lekki' };
  return { id, ownerId };
};

describe('transitionDeal', () => {
  it('[T1] opens a deal with its participants, reference, audit row and event', async () => {
    const listing = await listed();
    const [renterId, agentId] = [await h.make.user('renter'), await h.make.user('agent')];
    const mandateId = newId();
    await h.ctx.db.primary.insert(schema.mandates).values({ id: mandateId, listingId: listing.id, agentId, landlordId: listing.ownerId, status: 'active', startsOn: '2026-12-01', endsOn: '2027-03-01', commissionBps: 1000, commissionPayer: 'renter', editScope: [] });
    h.world.mandate = { id: mandateId, listingId: listing.id, agentId, landlordId: listing.ownerId, commissionBps: WORKED_DEAL.rates.agentCommission, commissionPayer: 'renter', editScope: [], startsOn: '2026-12-01', endsOn: '2027-03-01' };
    const dealId = newId();
    expect(await go({ dealId, event: 'question_asked', actor: user(renterId, 'renter'), context: { listingId: listing.id } })).toMatchObject({ transition: 'T1', from: null, to: 'INQUIRY', version: 1 });
    expect(await row(dealId)).toMatchObject({ reference: expect.stringMatching(/^KRB-2026-\d{6}$/), landlordId: listing.ownerId, agentId, mandateId });
    const [event] = await outbox(dealId);
    expect(event).toMatchObject({ type: 'deal.state_changed', payload: { from: null, to: 'INQUIRY' } });
    expect(new Set(event!.audience)).toEqual(new Set([renterId, listing.ownerId, agentId]));
    const [audit] = await h.ctx.db.primary.select().from(schema.auditLog).where(eq(schema.auditLog.entityId, dealId));
    expect(audit).toMatchObject({ action: 'deal.question_asked', actorId: renterId, after: { status: 'INQUIRY' } });
  });
  it('[T1][ERR DEAL_ALREADY_OPEN] allows one open deal per renter and listing, even at the same moment', async () => {
    const listing = await listed();
    const actor = user(await h.make.user('renter'), 'renter');
    const results = await Promise.allSettled([1, 2, 3].map(() => go({ dealId: newId(), event: 'question_asked', actor, context: { listingId: listing.id } })));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'DEAL_ALREADY_OPEN' });
  });
  it('[T1] nobody opens a deal on their own listing', async () => {
    const listing = await listed();
    await expect(go({ dealId: newId(), event: 'question_asked', actor: user(listing.ownerId, 'renter'), context: { listingId: listing.id } })).rejects.toMatchObject({ code: 'ROLE_NOT_ALLOWED' });
  });
  it('[E13][T6][ERR LISTING_HELD] never holds one listing for two renters', async () => {
    const listing = await listed();
    const deals = await Promise.all([1, 2].map(() => h.make.deal('TERMS_PENDING_LANDLORD', { listingId: listing.id, landlordId: listing.ownerId })));
    const results = await Promise.allSettled(deals.map((d) => go({ dealId: d.id, event: 'landlord_approved', actor: user(listing.ownerId, 'landlord') })));
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find((r) => r.status === 'rejected')!.reason).toMatchObject({ code: 'LISTING_HELD' });
  });
  it('[ERR VERSION_CONFLICT][ERR STATE_CHANGED][ERR NOT_FOUND] refuses stale versions, late events and unknown deals', async () => {
    const d = await h.make.deal('INQUIRY');
    const actor = user(d.renterId, 'renter');
    await expect(go({ dealId: d.id, event: 'pass', actor, expectedVersion: 7 })).rejects.toMatchObject({ code: 'VERSION_CONFLICT', details: { current_version: 1 } });
    await go({ dealId: d.id, event: 'pass', actor, expectedVersion: 1 });
    expect(await row(d.id)).toMatchObject({ status: 'CLOSED_PASSED', version: 2, closeReason: 'pass', closedAt: h.clock.now() });
    await expect(go({ dealId: d.id, event: 'withdraw', actor })).rejects.toMatchObject({ code: 'STATE_CHANGED', details: { current_state: 'CLOSED_PASSED' } });
    await expect(go({ dealId: newId(), event: 'pass', actor })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
  it('[T28][T31] remembers the state an exception came from', async () => {
    const d = await h.make.deal('DISPUTED');
    await go({ dealId: d.id, event: 'ledger_mismatch', actor: { type: 'system', job: 'reconcile' } });
    expect(await row(d.id)).toMatchObject({ status: 'SETTLEMENT_EXCEPTION', exceptionFromStatus: 'DISPUTED' });
    h.world.approvals.set('ok', { id: 'ok', kind: 'exception_resolution', payload: { deal_id: d.id }, status: 'approved', makerId: 'm', checkerId: 'c' });
    await go({ dealId: d.id, event: 'exception_resolved', actor: { type: 'staff', id: newId(), roles: ['finance_ops'], sessionId: newId() }, context: { approvalId: 'ok' } });
    expect(await row(d.id)).toMatchObject({ status: 'DISPUTED', exceptionFromStatus: null });
  });
  it('writes nothing when the caller’s transaction rolls back', async () => {
    const d = await h.make.deal('INQUIRY');
    await expect(h.ctx.db.tx(async (tx) => { await h.ctx.transitionDeal(tx, { dealId: d.id, event: 'pass', actor: user(d.renterId, 'renter') }); throw new Error('later step failed'); })).rejects.toThrow('later step failed');
    expect((await row(d.id)).status).toBe('INQUIRY');
    expect(await outbox(d.id)).toEqual([]);
  });
  it('leaves people whose access ended out of the event audience', async () => {
    const d = await h.make.deal('INQUIRY');
    await h.make.endAccess(d.id, d.agentId!);
    await go({ dealId: d.id, event: 'pass', actor: user(d.renterId, 'renter') });
    expect((await outbox(d.id))[0]!.audience).not.toContain(d.agentId);
  });
  it('writes the whole happy path from offer to settled', async () => {
    const listing = await listed();
    const d = await h.make.deal('NEGOTIATING', { listingId: listing.id, landlordId: listing.ownerId, moveInOn: '2026-12-16' });
    const [renter, landlord] = [user(d.renterId, 'renter'), user(d.landlordId, 'landlord')];
    const job: Actor = { type: 'system', job: 'test' };
    const partner: Actor = { type: 'partner', eventId: newId() };
    const set = (v: Partial<typeof schema.deals.$inferInsert>) => h.ctx.db.primary.update(schema.deals).set(v).where(and(eq(schema.deals.id, d.id)));
    h.world.bids.set('b', { id: 'b', dealId: d.id, side: 'landlord_side', status: 'active', annualRent: WORKED_DEAL.annualRent, moveInOn: '2026-12-16', expiresAt: new Date('2026-12-15T09:00:00Z') });
    Object.assign(h.world, { inspection: 'completed', agreedTerms: { version: 1, renterTotal: WORKED_DEAL.renterPays }, held: WORKED_DEAL.renterPays, caseBlocks: false });
    const seen: DealStatus[] = [];
    const step = async (event: TransitionInput['event'], actor: Actor, context = {}) => { seen.push((await go({ dealId: d.id, event, actor, context })).to); };
    await step('bid_accepted', renter, { bidId: 'b' });
    await step('landlord_approved', landlord);
    await set({ currentTermsVersion: 1, agreedTermsVersion: 1, payBy: new Date('2026-12-15T21:00:00Z') });
    await step('payment_started', renter, { termsVersion: 1 });
    await step('payment_confirmed', partner, { payment: { amount: WORKED_DEAL.renterPays, payerNameMatch: true } });
    h.clock.set('2026-12-15T23:00:00Z'); // midnight in Lagos on the 16th
    await step('move_in_date_reached', job);
    await set({ renterConfirmedAt: h.clock.now(), landlordConfirmedAt: h.clock.now() });
    await step('second_confirmation', landlord);
    await step('transfers_instructed', job);
    await step('all_payouts_paid', partner);
    h.clock.set('2026-12-14T09:00:00Z');
    expect(seen).toEqual(['TERMS_PENDING_LANDLORD', 'AWAITING_PAYMENT', 'PAYMENT_PROCESSING', 'FUNDED', 'AWAITING_MOVE_IN_CONFIRMATION', 'RELEASE_APPROVED', 'SETTLEMENT_PROCESSING', 'SETTLED']);
    expect((await row(d.id)).version).toBe(9);
  });
});

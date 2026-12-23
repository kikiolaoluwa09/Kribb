import { eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { FeeVatPolicy } from '../../src/contracts/index.js';
import { recompute } from '../../src/modules/terms/snapshot.js';
import { q, schema } from '../../src/platform/db/index.js';
import { applyBps, bps, negate } from '../../src/platform/money/index.js';
import { DAYS, HOURS } from '../clock.js';
import { useTerms } from '../helpers/terms.js';

const t = useTerms();
const { h, p } = t;
/** As 05 will start a payment. */
const pay = (d: { dealId: string; renter: { id: string } }, termsVersion: number) => h.ctx.db.tx((tx) => h.ctx.transitionDeal(tx, { dealId: d.dealId, event: 'payment_started', actor: { type: 'user', id: d.renter.id, role: 'renter', sessionId: d.renter.id }, context: { termsVersion } }));

describe('the renter agrees', () => {
  it('[FR-9.10][R7] stores when, and which version', async () => {
    const d = await t.approved(t.pending());
    expect(await t.ok(t.answer(d.dealId, 1, 'agree', d.renter.token))).toMatchObject({ status: 'agreed', deal: { agreed_terms_version: 1 } });
    expect((await t.version(d.dealId, 1)).renterAgreedAt).toEqual(h.clock.now());
    expect(await h.ctx.ports.terms.agreed(d.dealId)).toMatchObject({ version: 1, renterTotal: 250_000_000 });
    const { version } = await t.deal(d.dealId);
    await t.ok(t.answer(d.dealId, 1, 'agree', d.renter.token)); // saying it twice changes nothing
    expect((await t.deal(d.dealId)).version).toBe(version);
    expect((await t.answer(d.dealId, 1, 'decline', d.renter.token)).code).toBe('STATE_CHANGED');
  });
  it('[FR-11.2] not after the time to pay has passed', async () => {
    const d = await t.approved(t.pending());
    const now = h.clock.now();
    h.clock.advance(36 * HOURS);
    for (const r of [await t.answer(d.dealId, 1, 'agree', d.renter.token), await t.change(d, { annual_rent: 250_000_000 }), await t.propose(d, { annual_rent: 230_000_000 })]) {
      expect(r).toMatchObject({ code: 'STATE_CHANGED', body: { error: { details: { pay_by: 'passed' } } } });
    }
    h.clock.set(now);
  });
});

describe('the landlord changes agreed terms', () => {
  it('[E6][T8][R7][FR-9.10][ERR TERMS_CHANGED] a new rent makes a new version with a new commission, and the renter must agree again', async () => {
    const d = await t.agreed(t.pendingWithAgent());
    const { payBy } = await t.deal(d.dealId);
    const before = await t.version(d.dealId, 1);
    h.clock.advance(HOURS);
    expect(await t.ok(t.change(d, { annual_rent: 250_000_000 }))).toMatchObject({ version: 2, status: 'approved', deal: { status: 'AWAITING_PAYMENT', current_terms_version: 2, agreed_terms_version: 1 } });
    expect((await t.deal(d.dealId)).payBy).toEqual(payBy); // G-10
    expect(await h.ctx.ports.terms.get(d.dealId, 2)).toMatchObject({ agentNet: 25_000_000, renterTotal: 290_000_000, landlordNet: 256_250_000, kribbTotal: 8_750_000 });
    expect(await t.version(d.dealId, 1)).toEqual({ ...before, status: 'superseded' });
    expect((await t.events('terms.changed', d.dealId)).map((e) => e.payload)).toEqual([{ deal_id: d.dealId, version: 2, change: 'landlord_changed' }]);

    // The old total can't be paid or agreed to, whatever is on the screen.
    await t.configure('deal.require_confirmed_inspection_before_payment', false);
    expect(await h.ctx.ports.terms.agreed(d.dealId)).toBeNull();
    for (const shown of [1, 2]) await expect(pay(d, shown)).rejects.toMatchObject({ code: 'TERMS_CHANGED' });
    expect((await t.answer(d.dealId, 1, 'agree', d.renter.token)).code).toBe('TERMS_CHANGED');
    await t.ready(d.dealId, 2);
    await t.ok(t.answer(d.dealId, 2, 'agree', d.renter.token));
    await pay(d, 2);

    // Once a payment is in progress nothing can change.
    for (const r of [await t.change(d, { annual_rent: 240_000_000 }), await t.propose(d, { annual_rent: 240_000_000 }), await t.answer(d.dealId, 2, 'decline', d.renter.token)]) expect(r).toMatchObject({ status: 409, code: 'STATE_CHANGED' });
    expect(await t.versions(d.dealId)).toEqual(['1 superseded', '2 agreed']);
  });
  it('[ERR VERSION_CONFLICT][R23] needs a fresh If-Match, a real change, a fair rent and a date in reach', async () => {
    const d = await t.agreed(t.pending());
    expect((await t.change(d, { annual_rent: 250_000_000 }, 1)).code).toBe('VERSION_CONFLICT');
    expect((await p.send('PUT', `/v1/deals/${d.dealId}/terms`, { token: d.owner.token, body: { annual_rent: 250_000_000 } })).code).toBe('VALIDATION_FAILED');
    for (const [body, code] of [[{ annual_rent: 240_000_000 }, 'VALIDATION_FAILED'], [{ annual_rent: 100_000_000 }, 'OFFER_BELOW_FLOOR'], [{ move_in_on: '2026-12-14' }, 'VALIDATION_FAILED'], [{ move_in_on: '2028-01-01' }, 'VALIDATION_FAILED']] as const) expect((await t.change(d, body)).code).toBe(code);
    expect(await t.versions(d.dealId)).toEqual(['1 agreed']);
  });
  it('[T8] config can make a change restart the 36 hours, and the hold follows', async () => {
    const d = await t.agreed(t.pending());
    const start = h.clock.now();
    h.clock.advance(HOURS);
    await t.configure('deal.terms_change_restarts_pay_by', true);
    await t.ok(t.change(d, { annual_rent: 250_000_000 }));
    const due = new Date(start.getTime() + 37 * HOURS);
    expect([(await t.deal(d.dealId)).payBy, (await t.row(d.id)).holdUntil]).toEqual([due, due]);
    await t.db().delete(schema.configValues).where(sql`key = 'deal.terms_change_restarts_pay_by' AND effective_from = ${h.clock.now().toISOString()}::timestamptz`);
    await h.ctx.config.refresh();
  });
  it('[R7] a change racing an agreement never leaves the renter agreed to something else', async () => {
    for (let i = 0; i < 5; i++) {
      const d = await t.approved(t.pending());
      const [change, agree] = await Promise.all([t.change(d, { annual_rent: 250_000_000 }), t.answer(d.dealId, 1, 'agree', d.renter.token)]);
      expect([change.status, agree.status].filter((s) => s === 200)).toHaveLength(1);
      if (agree.status === 200) expect([change.code, await t.versions(d.dealId)]).toEqual(['VERSION_CONFLICT', ['1 agreed']]);
      else expect([agree.code, await t.versions(d.dealId), await h.ctx.ports.terms.agreed(d.dealId)]).toEqual(['TERMS_CHANGED', ['1 superseded', '2 approved'], null]);
    }
  });
});

describe('the renter declines a change', () => {
  it('[T9][FR-9.10] goes back to the last agreed version and creates nothing', async () => {
    const d = await t.agreed(t.pending());
    await t.ok(t.change(d, { annual_rent: 250_000_000, move_in_on: '2027-02-01' }));
    await t.ok(t.change(d, { annual_rent: 260_000_000 }));
    expect((await t.deal(d.dealId)).moveInOn).toBe('2027-02-01');
    expect((await t.answer(d.dealId, 2, 'decline', d.renter.token)).code).toBe('TERMS_CHANGED');
    expect(await t.ok(t.answer(d.dealId, 3, 'decline', d.renter.token))).toMatchObject({ version: 1, status: 'agreed', deal: { current_terms_version: 1, agreed_terms_version: 1 } });
    expect(await t.versions(d.dealId)).toEqual(['1 agreed', '2 superseded', '3 declined']);
    expect((await t.deal(d.dealId)).moveInOn).toBe('2027-01-15');
    expect(await h.ctx.ports.terms.agreed(d.dealId)).toMatchObject({ version: 1 }); // payable again
  });
  it('[T9] with nothing agreed yet, goes back to the last version the landlord approved (G-10)', async () => {
    const d = await t.approved(t.pending());
    expect(await t.answer(d.dealId, 1, 'decline', d.renter.token)).toMatchObject({ code: 'STATE_CHANGED', body: { error: { details: { terms: 'nothing_to_return_to' } } } }); // G-100
    await t.ok(t.change(d, { annual_rent: 250_000_000 }));
    await t.ok(t.answer(d.dealId, 2, 'decline', d.renter.token));
    expect(await t.versions(d.dealId)).toEqual(['1 approved', '2 declined']);
    expect(await t.deal(d.dealId)).toMatchObject({ status: 'AWAITING_PAYMENT', currentTermsVersion: 1, agreedTermsVersion: null });
  });
});

describe('the renter proposes', () => {
  it('[E25] while the landlord decides the agreed version can still be paid, and a refusal leaves it as it was', async () => {
    const d = await t.agreed(t.pending());
    expect(await t.ok(t.propose(d, { annual_rent: 230_000_000 }))).toMatchObject({ version: 2, status: 'pending_landlord', deal: { current_terms_version: 1, agreed_terms_version: 1 } });
    expect(await t.view(d.dealId, d.owner.token)).toMatchObject({ terms: { current_version: 1, proposed_version: 2 }, money: { version: 1 } });
    expect(await h.ctx.ports.terms.agreed(d.dealId)).toMatchObject({ version: 1 });
    expect((await t.answer(d.dealId, 2, 'agree', d.renter.token)).code).toBe('TERMS_CHANGED');
    expect(await t.ok(t.answer(d.dealId, 2, 'reject', d.owner.token))).toMatchObject({ version: 2, status: 'declined', deal: { status: 'AWAITING_PAYMENT', current_terms_version: 1, agreed_terms_version: 1 } });
    expect(await t.versions(d.dealId)).toEqual(['1 agreed', '2 declined']);
    expect((await t.answer(d.dealId, 2, 'approve', d.owner.token)).code).toBe('STATE_CHANGED');
    expect((await t.view(d.dealId, d.owner.token)).terms.proposed_version).toBeNull();
  });
  it('[E25][T8] an approved proposal comes into force, and the renter still has to agree to it', async () => {
    const d = await t.agreed(t.pendingWithAgent());
    await t.ok(t.propose(d, { annual_rent: 235_000_000 }));
    await t.ok(t.propose(d, { annual_rent: 230_000_000, move_in_on: '2027-01-20' }));
    await t.ready(d.dealId, 3);
    expect((await t.events('terms.pending_approval', d.dealId)).map((e) => e.payload)).toContainEqual({ deal_id: d.dealId, version: 3 });
    expect((await t.answer(d.dealId, 2, 'approve', d.owner.token)).code).toBe('TERMS_CHANGED');
    expect(await t.answer(d.dealId, 3, 'approve', d.agent.token)).toMatchObject({ code: 'ONLY_LANDLORD_ACCEPTS' });
    await t.ok(t.answer(d.dealId, 3, 'approve', d.owner.token));
    expect(await t.versions(d.dealId)).toEqual(['1 superseded', '2 superseded', '3 approved']);
    expect(await t.deal(d.dealId)).toMatchObject({ currentTermsVersion: 3, agreedTermsVersion: 1, moveInOn: '2027-01-20' });
    expect(await h.ctx.ports.terms.agreed(d.dealId)).toBeNull();
    await t.ok(t.answer(d.dealId, 3, 'agree', d.renter.token));
    expect(await h.ctx.ports.terms.agreed(d.dealId)).toMatchObject({ version: 3, agentNet: 23_000_000 });
  });
});

describe('the agent leaves', () => {
  it('[E7][FR-8.7] the next version has no commission, and the one before keeps it', async () => {
    const d = await t.agreed(t.pendingWithAgent());
    await t.ok(p.post(`/v1/mandates/${d.mandateId}/end`, {}, d.owner.token));
    await t.ok(t.change(d, { move_in_on: '2027-02-01' }));
    const [one, two] = [await h.ctx.ports.terms.get(d.dealId, 1), await h.ctx.ports.terms.get(d.dealId, 2)];
    expect(one).toMatchObject({ agentNet: 24_000_000 });
    expect(two!.lines.map((l) => l.code)).toEqual(['annual_rent', 'caution_deposit', 'landlord_fee']);
    expect(two).toMatchObject({ renterTotal: 250_000_000, landlordNet: 240_400_000, agentNet: 0 });
    expect((await p.get(`/v1/deals/${d.dealId}/terms/1`, d.agent.token)).code).toBe('NOT_A_PARTY');
    expect((await t.events('terms.changed', d.dealId))[0]!.audience).not.toContain(d.agent.id);
  });
  it('[E7][FR-8.7] an agent who hosted the visit still earns on the next version', async () => {
    const now = h.clock.now();
    const d = await t.withAgent();
    await t.hours(d.agent.id);
    const visit = await t.visit(d, '2026-12-21T10:00:00.000Z');
    await t.ok(t.act(visit, 'confirm', d.agent.token));
    h.clock.set('2026-12-21T12:00:00Z');
    await t.agreed(t.priced(d));
    await t.ok(p.post(`/v1/mandates/${d.mandateId}/end`, {}, d.owner.token));
    await t.ok(t.change(d, { annual_rent: 250_000_000 }));
    expect(await h.ctx.ports.terms.get(d.dealId, 2)).toMatchObject({ agentNet: 25_000_000 });
    h.clock.set(now);
  });
});

describe('versions are frozen', () => {
  it('[R7][R8] the database refuses to edit or delete one', async () => {
    const d = await t.agreed(t.pending());
    const refused = async (set: Partial<typeof schema.termsVersions.$inferInsert>) => {
      const e = await h.ctx.db.tx((tx) => q(tx).update(schema.termsVersions).set(set).where(eq(schema.termsVersions.dealId, d.dealId))).catch((x: Error) => x) as Error;
      return String((e.cause as Error | undefined)?.message);
    };
    for (const set of [{ lines: [] }, { renterTotal: negate(applyBps(await rent(d.dealId), bps(1))) }, { configSnapshot: {} }, { tenancyStart: '2030-01-01' }]) expect(await refused(set)).toContain('frozen');
    for (const set of [{ agreementDocKey: 'agreement/other.pdf' }, { landlordApprovedAt: new Date(0) }, { renterAgreedAt: null }]) expect(await refused(set)).toContain('set once');
    const gone = await h.ctx.db.tx((tx) => q(tx).delete(schema.termsVersions).where(eq(schema.termsVersions.dealId, d.dealId))).catch((x: Error) => x) as Error;
    expect(String((gone.cause as Error).message)).toMatch(/never deleted|permission denied/);
  });
  it('[R7][FR-9.9] new rates apply from their date to new versions only, and every version can be worked out again', async () => {
    const d = await t.agreed(t.pendingWithAgent());
    h.clock.advance(HOURS);
    await t.configure('fees.renter_service_fee_bps', 300);
    await t.configure('fees.landlord_agent_deal_bps', 100);
    await t.ok(t.change(d, { move_in_on: '2027-02-02' }));
    const [one, two] = [(await h.ctx.ports.terms.get(d.dealId, 1))!, (await h.ctx.ports.terms.get(d.dealId, 2))!];
    expect([one.renterTotal, one.landlordNet, two.renterTotal, two.landlordNet]).toEqual([278_800_000, 246_400_000, 281_200_000, 247_600_000]);
    expect(two.configSnapshot).toMatchObject({
      format: 1, mandate: { commission_bps: 1000, commission_payer: 'renter' }, landlord_plan: 'test_plan',
      rates: { renter_service_fee: { bps: 300, effective_from: h.clock.now().toISOString() }, landlord_agent_deal: { bps: 100 }, landlord_direct: { bps: 400, effective_from: '2026-01-01T00:00:00.000Z' }, commission_cap: { bps: null } },
      vat: { treatment: 'inclusive', effective_from: '2026-01-01T00:00:00.000Z', lines: [{ code: 'renter_service_fee', gross: 7_200_000, vat_bps: 750 }, { code: 'landlord_fee', gross: 2_400_000 }] },
    });
    // Years later, from the row alone.
    h.clock.advance(5 * 365 * DAYS);
    for (const v of [one, two]) {
      const again = recompute(d.dealId, v.version, v.configSnapshot);
      expect([again.lines, again.renterTotal, again.landlordNet, again.agentNet, again.kribbTotal]).toEqual([v.lines, v.renterTotal, v.landlordNet, v.agentNet, v.kribbTotal]);
    }
    h.clock.set('2026-12-14T12:00:00Z');
    await t.db().delete(schema.configValues).where(sql`key IN ('fees.renter_service_fee_bps', 'fees.landlord_agent_deal_bps') AND effective_from > '2026-12-01'`);
    await h.ctx.config.refresh();
  });
  it('[R7] VAT on top needs a new policy and nothing else, and leaves old versions alone (Q22)', async () => {
    const d = await t.agreed(t.pendingWithAgent());
    const { feeVat } = h.ctx.openPolicies;
    const onTop: FeeVatPolicy = {
      questionRef: 'Q22', confirmed: true, breakdown: (gross) => ({ gross, net: gross, vat: applyBps(gross, bps(0)), vatBps: bps(0), treatment: 'none', showOnReceipt: true }),
      extraLines: (lines) => lines.map((l) => {
        const vat = applyBps(l.amount < 0 ? negate(l.amount) : l.amount, bps(750));
        return { ...l, code: 'fee_vat', label: `VAT on ${l.label}`, amount: l.amount < 0 ? negate(vat) : vat, basis: { kind: 'fixed' } };
      }),
    };
    h.ctx.openPolicies.feeVat = onTop;
    try { await t.ok(t.change(d, { move_in_on: '2027-02-03' })); } finally { h.ctx.openPolicies.feeVat = feeVat; }
    const [one, two] = [(await h.ctx.ports.terms.get(d.dealId, 1))!, (await h.ctx.ports.terms.get(d.dealId, 2))!];
    expect(one).toMatchObject({ renterTotal: 278_800_000, landlordNet: 246_400_000, kribbTotal: 8_400_000 });
    expect(two).toMatchObject({ renterTotal: 279_160_000, landlordNet: 246_130_000, agentNet: 24_000_000, kribbTotal: 9_030_000 });
    expect(recompute(d.dealId, 2, two.configSnapshot)).toMatchObject({ lines: two.lines, renterTotal: two.renterTotal }); // even with the old policy back
  });
});
const rent = async (dealId: string) => (await h.ctx.ports.terms.get(dealId, 1))!.lines[0]!.amount;
